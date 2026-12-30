import { expect, test } from 'vitest';
import { REPORT_URL } from '../../src/main/links';

test('los fallos se cuentan en esta copia, no en el proyecto original', () => {
  expect(REPORT_URL).toBe('https://github.com/BedrockEngineeringCollective/ss-link-multi-coop/issues/new/choose');
});
