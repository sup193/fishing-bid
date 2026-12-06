import { useCallback, useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { api } from './api.js';

export default function NotificationCenter() {
  const [notifications, setNotifications] = useState([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setNotifications(await api.notifications());
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    }
  }, []);

  useEffect(() => {
    load();
    const interval = window.setInterval(load, 15_000);
    return () => window.clearInterval(interval);
  }, [load]);

  const markRead = async notification => {
    try {
      await api.markNotificationRead(notification.id);
      setNotifications(current => current.map(item => item.id === notification.id ? { ...item, read: true } : item));
    } catch (readError) {
      setError(readError.message);
    }
  };

  return <section className="buyer-notifications" aria-label="Payment and marketplace notifications">
    <div className="buyer-notifications-heading"><Bell size={17} /><strong>Payment &amp; marketplace notifications</strong><span>{notifications.filter(item => !item.read).length} unread</span></div>
    {error && <p className="notice" role="alert">{error}</p>}
    {notifications.map(notification => <article className={`buyer-notification${notification.read ? ' is-read' : ''}`} key={notification.id}>
      <div><strong>{notification.title}</strong><p>{notification.message}</p><small>{new Date(notification.createdAt).toLocaleString()}</small></div>
      {!notification.read && <button type="button" onClick={() => markRead(notification)} aria-label={`Mark read: ${notification.title}`}>Mark read</button>}
    </article>)}
    {!notifications.length && !error && <p className="empty">Payment and marketplace updates will appear here.</p>}
  </section>;
}
