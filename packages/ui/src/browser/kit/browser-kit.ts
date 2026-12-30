/**
 * @mechanic ui-browser-kit
 * @responsibility Be the ui package's one browser-side surface for other packages: the wire contract types, the API client, the run-view reducer and its state, and the eruption rhythm.
 * @hides A second, browser-only entry of the ui package (`@limnos/ui/browser-kit`), next to its server entry, compiled from source into the consumer's bundle. Where each piece lives inside ui, so ui can move files without breaking a consumer. It holds only browser-safe code (no Node imports, no app state, no components) and knows no consumer.
 * @interface The subpath export `@limnos/ui/browser-kit`: every contract type, `UiApiClient` + `Unsubscribe`, `RunViewReducer` + `RunViewAction` and the run-view-state types, `EruptionRhythm` with its types and `seededRandom`.
 * @dependsOn ui-api-contract, ui-api-client, run-view-store, run-view-state, eruption-rhythm
 * @rejected Deep imports into ui's `src/`: every move inside ui would silently break the consumer. A `@limnos/ui-core` package for the contract, client and reducer: it splits the web app over two packages for one consumer.
 */
export type * from '../../contract/ui-api-contract';
export { UiApiClient } from '../api/ui-api-client';
export type { Unsubscribe } from '../api/ui-api-client';
export { RunViewReducer } from '../state/run-view-reducer';
export type { RunViewAction } from '../state/run-view-reducer';
export type { LiveEntry, LiveNode, RunViewState, WarningView } from '../state/run-view-state';
export { BURST_TICKS, EruptionRhythm } from '../presentation/eruption-rhythm';
export type { EruptionActivity, EruptionBeat, EruptionRates, EruptionTempo, Random } from '../presentation/eruption-rhythm';
export { seededRandom } from '../presentation/volcano-scene';
