// The public entry of @limnos/ui: the server the CLI's `ui` command starts. The browser bundle
// imports nothing from here; it uses `contract/ui-api-contract.ts` only.
export { DEFAULT_HOST, DEFAULT_PORT, startUiServer } from './server/ui-server.js';
export type { UiServer, UiServerOptions } from './server/ui-server.js';
export type { SpeechSettings } from './server/speech/speech-services.js';
