/**
 * The composition root of the browser app: one of each store and service, wired together.
 */
import { api } from './api/ui-api-client';
import { UiRouter } from './router/ui-router';
import { RunsListStore, RunViewStore } from './state/run-view-store';
import { Theme } from './ui/theme';

export const router = new UiRouter();
export const runsList = new RunsListStore(api);
export const runView = new RunViewStore(api);
export const theme = new Theme();
export { api };
