import { test, expect } from '@playwright/test';
import { e2eApiUrl, e2eMobileApiUrl } from './urls.js';

test.beforeEach(async ({ request }, testInfo) => {
  const apiUrl = testInfo.project.name === 'mobile-expo-web' ? e2eMobileApiUrl : e2eApiUrl;
  const response = await request.post(`${apiUrl.replace(/\/api$/, '')}/__test/reset`);
  expect(response.ok(), 'the isolated E2E API fixture should reset before each test').toBeTruthy();
});
