"""Train the fish image classifier used by the upload prediction flow.

Usage:
    python train.py
    python train.py --epochs 10 --batch-size 32

Provide either train/val/test folders per class, or a single FishImgDataset/val/<fish-class> folder; the latter is split reproducibly into train/val/test.
"""

from __future__ import annotations

import argparse
import json
import os
import random
from pathlib import Path

import numpy as np
import tensorflow as tf
from sklearn.utils.class_weight import compute_class_weight

SEED = 42
IMAGE_SIZE = (224, 224)
AUTOTUNE = tf.data.AUTOTUNE


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Train the fish image classifier.")
    parser.add_argument("--dataset", type=Path, default=Path(__file__).resolve().parent / "FishImgDataset")
    parser.add_argument("--output", type=Path, default=Path("server/models"))
    parser.add_argument("--epochs", type=int, default=8)
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--fine-tune", type=int, default=2, help="Extra epochs after unfreezing the final backbone layers.")
    return parser.parse_args()


IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}


def collect_class_files(path: Path) -> tuple[list[str], dict[str, list[Path]]]:
    class_dirs = sorted(item for item in path.iterdir() if item.is_dir())
    if not class_dirs:
        raise ValueError(f"No class folders found under {path}")
    classes: dict[str, list[Path]] = {}
    for class_dir in class_dirs:
        files = sorted(file for file in class_dir.rglob("*")
                       if file.is_file() and file.suffix.lower() in IMAGE_EXTENSIONS)
        if files:
            classes[class_dir.name] = files
    if not classes:
        raise ValueError(f"No JPG, JPEG, PNG, or WEBP images found under {path}")
    return list(classes), classes


def resolve_splits(dataset_root: Path) -> tuple[list[str], dict[str, tuple[list[Path], list[int]]]]:
    train_path, val_path, test_path = (dataset_root / name for name in ("train", "val", "test"))
    if all(path.is_dir() for path in (train_path, val_path, test_path)):
        class_names, train_classes = collect_class_files(train_path)
        val_names, val_classes = collect_class_files(val_path)
        test_names, test_classes = collect_class_files(test_path)
        if class_names != val_names or class_names != test_names:
            raise ValueError("train, val, and test class folders do not match")
        split_classes = {"train": train_classes, "val": val_classes, "test": test_classes}
        splits = {}
        for split_name, by_class in split_classes.items():
            paths, labels = [], []
            for class_index, class_name in enumerate(class_names):
                paths.extend(by_class[class_name])
                labels.extend([class_index] * len(by_class[class_name]))
            splits[split_name] = (paths, labels)
        return class_names, splits

    source = val_path if val_path.is_dir() else dataset_root
    class_names, class_files = collect_class_files(source)
    rng = random.Random(SEED)
    split_paths = {name: ([], []) for name in ("train", "val", "test")}
    for class_index, class_name in enumerate(class_names):
        files = list(class_files[class_name])
        rng.shuffle(files)
        if len(files) < 3:
            raise ValueError(
                f"Class '{class_name}' has only {len(files)} image(s); at least 3 are needed "
                "to create separate train, validation, and test samples."
            )
        test_count = max(1, round(len(files) * 0.15))
        val_count = max(1, round(len(files) * 0.15))
        if test_count + val_count >= len(files):
            test_count, val_count = 1, 1
        split_files = {
            "test": files[:test_count],
            "val": files[test_count:test_count + val_count],
            "train": files[test_count + val_count:]
        }
        for split_name, selected in split_files.items():
            paths, labels = split_paths[split_name]
            paths.extend(selected)
            labels.extend([class_index] * len(selected))
    return class_names, split_paths


def load_split(paths: list[Path], labels: list[int], batch_size: int, shuffle: bool) -> tf.data.Dataset:
    dataset = tf.data.Dataset.from_tensor_slices(([str(path) for path in paths], labels))
    if shuffle:
        dataset = dataset.shuffle(buffer_size=len(paths), seed=SEED, reshuffle_each_iteration=True)

    def load_image(filename: tf.Tensor, label: tf.Tensor) -> tuple[tf.Tensor, tf.Tensor]:
        image_bytes = tf.io.read_file(filename)
        image = tf.io.decode_image(image_bytes, channels=3, expand_animations=False)
        image.set_shape([None, None, 3])
        image = tf.image.resize(image, IMAGE_SIZE)
        return tf.cast(image, tf.float32), label

    return dataset.map(load_image, num_parallel_calls=AUTOTUNE).batch(batch_size).prefetch(AUTOTUNE)


def dataset_labels(dataset: tf.data.Dataset) -> np.ndarray:
    labels = []
    for _, batch_labels in dataset.unbatch().batch(1024):
        labels.extend(batch_labels.numpy().tolist())
    return np.asarray(labels, dtype=np.int64)


def build_model(class_count: int) -> tuple[tf.keras.Model, tf.keras.Model]:
    augmentation = tf.keras.Sequential(
        [
            tf.keras.layers.RandomFlip("horizontal"),
            tf.keras.layers.RandomRotation(0.08),
            tf.keras.layers.RandomZoom(0.12),
            tf.keras.layers.RandomContrast(0.1),
        ],
        name="fish_augmentation",
    )
    backbone = tf.keras.applications.EfficientNetB0(
        include_top=False,
        weights="imagenet",
        input_shape=(*IMAGE_SIZE, 3),
    )
    backbone.trainable = False
    inputs = tf.keras.Input(shape=(*IMAGE_SIZE, 3), name="fish_image")
    x = augmentation(inputs)
    x = tf.keras.applications.efficientnet.preprocess_input(x)
    x = backbone(x, training=False)
    x = tf.keras.layers.GlobalAveragePooling2D()(x)
    x = tf.keras.layers.Dropout(0.3)(x)
    outputs = tf.keras.layers.Dense(class_count, activation="softmax", name="fish_class")(x)
    model = tf.keras.Model(inputs, outputs, name="fish_classifier")
    model.compile(optimizer=tf.keras.optimizers.Adam(1e-3), loss="sparse_categorical_crossentropy", metrics=["accuracy"])
    return model, backbone


def main() -> None:
    args = parse_args()
    random.seed(SEED)
    np.random.seed(SEED)
    tf.random.set_seed(SEED)
    tf.keras.utils.set_random_seed(SEED)

    if not args.dataset.is_dir():
        raise FileNotFoundError(f"Dataset folder not found: {args.dataset.resolve()}")
    class_names, splits = resolve_splits(args.dataset)
    train_paths, train_labels = splits["train"]
    val_paths, val_labels = splits["val"]
    test_paths, test_labels = splits["test"]

    print(f"TensorFlow: {tf.__version__}")
    print(f"Devices: {tf.config.list_physical_devices()}")
    print(f"Dataset: {args.dataset.resolve()}")
    print(f"Split sizes: train={len(train_paths)}, val={len(val_paths)}, test={len(test_paths)}")
    train_data = load_split(train_paths, train_labels, args.batch_size, shuffle=True)
    val_data = load_split(val_paths, val_labels, args.batch_size, shuffle=False)
    test_data = load_split(test_paths, test_labels, args.batch_size, shuffle=False)
    weights = compute_class_weight("balanced", classes=np.arange(len(class_names)), y=train_labels)
    class_weights = {index: float(weight) for index, weight in enumerate(weights)}
    print(f"Classes ({len(class_names)}): {', '.join(class_names)}")
    print(f"Images: train={len(train_labels)}")

    output_dir = args.output
    output_dir.mkdir(parents=True, exist_ok=True)
    model_path = output_dir / "fish_classifier.keras"
    labels_path = output_dir / "fish_labels.json"
    metrics_path = output_dir / "fish_metrics.json"
    with labels_path.open("w", encoding="utf-8") as file:
        json.dump({"classes": class_names, "image_size": list(IMAGE_SIZE)}, file, indent=2)

    model, backbone = build_model(len(class_names))
    callbacks = [
        tf.keras.callbacks.ModelCheckpoint(model_path, monitor="val_accuracy", save_best_only=True),
        tf.keras.callbacks.EarlyStopping(monitor="val_accuracy", patience=2, restore_best_weights=True),
        tf.keras.callbacks.ReduceLROnPlateau(monitor="val_loss", factor=0.3, patience=1, min_lr=1e-6),
    ]
    print("Training classifier head...")
    model.fit(train_data, validation_data=val_data, epochs=args.epochs, class_weight=class_weights, callbacks=callbacks)

    if args.fine_tune > 0:
        backbone.trainable = True
        for layer in backbone.layers[:-30]:
            layer.trainable = False
        model.compile(optimizer=tf.keras.optimizers.Adam(1e-5), loss="sparse_categorical_crossentropy", metrics=["accuracy"])
        print(f"Fine-tuning final backbone layers for up to {args.fine_tune} epoch(s)...")
        model.fit(train_data, validation_data=val_data, epochs=args.fine_tune, class_weight=class_weights, callbacks=callbacks)

    model = tf.keras.models.load_model(model_path)
    test_loss, test_accuracy = model.evaluate(test_data, verbose=1)
    metrics = {"test_loss": float(test_loss), "test_accuracy": float(test_accuracy), "classes": class_names}
    with metrics_path.open("w", encoding="utf-8") as file:
        json.dump(metrics, file, indent=2)
    print(f"Test accuracy: {test_accuracy:.4f}")
    print(f"Saved model: {model_path.resolve()}")
    print(f"Saved labels: {labels_path.resolve()}")
    print(f"Saved metrics: {metrics_path.resolve()}")


if __name__ == "__main__":
    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "1")
    main()
