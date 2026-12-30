import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { PRODUCT, TEST_PRODUCT } from '../../src/build/product';

test('la identidad de la app publicada no cambia nunca: sin ella, las instaladas dejan de actualizarse', () => {
  expect(PRODUCT).toEqual({
    id: 'sslinkcoop',
    name: 'ss-link-coop',
    repoUrl: 'https://github.com/BedrockEngineeringCollective/ss-link-multi-coop',
    feedUrl: 'https://github.com/BedrockEngineeringCollective/ss-link-multi-coop/releases/latest/download',
  });
});

test('la compilación de prueba no comparte nada con la de verdad: ni instalación, ni partidas, ni actualizaciones', () => {
  expect(TEST_PRODUCT.id).not.toBe(PRODUCT.id);
  expect(TEST_PRODUCT.name).not.toBe(PRODUCT.name); // la carpeta de datos lleva este nombre
  expect(new URL(TEST_PRODUCT.feedUrl).hostname).toBe('127.0.0.1');
});

test('no comparte nada con la app original: ni instalación, ni partidas, ni actualizaciones', () => {
  expect(PRODUCT.id).not.toBe('sslink');
  expect(PRODUCT.name).not.toBe('ss-link');
  expect(PRODUCT.feedUrl).not.toContain('SamuelFriasNieto');
});

test('ejecutada desde el código usa la misma carpeta de datos que la instalada, no la de la original', () => {
  expect(JSON.parse(readFileSync('package.json', 'utf8')).productName).toBe(PRODUCT.name);
});
