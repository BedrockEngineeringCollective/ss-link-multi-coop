// Quién es la app instalada (ADR 0016). Lo usan el empaquetado (lo carga Node: no puede importar nada) y el proceso
// principal, que lo recibe al compilar.

export interface Product {
  /** Nombre del paquete para Squirrel y de su carpeta en %LOCALAPPDATA%. */
  readonly id: string;
  /** Nombre visible, del ejecutable y de la carpeta de datos en %APPDATA%. */
  readonly name: string;
  readonly repoUrl: string;
  /** De dónde bajan las versiones nuevas (la carpeta que contiene el archivo RELEASES). */
  readonly feedUrl: string;
}

// Copia no oficial de https://github.com/SamuelFriasNieto/ss-link: identidad propia, para no instalarse encima de la original ni recibir sus versiones.
const REPO = 'https://github.com/BedrockEngineeringCollective/ss-link-multi-coop';

/** No cambies `id`, `name` ni `feedUrl`: las apps ya instaladas dejarían de actualizarse (y de encontrar sus partidas). */
export const PRODUCT: Product = {
  id: 'sslinkcoop',
  name: 'ss-link-coop',
  repoUrl: REPO,
  feedUrl: `${REPO}/releases/latest/download`, // GitHub lleva a la última versión publicada; los borradores no cuentan
};

/** Para probar la instalación y las actualizaciones sin tocar la app ni las partidas de verdad. */
export const TEST_PRODUCT: Product = { id: 'sslinkprueba', name: 'ss-link-prueba', repoUrl: REPO, feedUrl: 'http://127.0.0.1:8799' };
