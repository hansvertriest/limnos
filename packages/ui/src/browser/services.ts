/**
 * The composition root of the browser app: one of each store and service, wired together.
 */
import { api } from './api/ui-api-client';
import { UiRouter } from './router/ui-router';
import { BuddyStore } from './state/buddy-store';
import { ReviewMarks } from './state/review-marks';
import { ReviewStore } from './state/review-store';
import { RunsListStore, RunViewStore } from './state/run-view-store';
import { Theme } from './ui/theme';

export const router = new UiRouter();
export const runsList = new RunsListStore(api);
export const runView = new RunViewStore(api);
export const theme = new Theme();
/** Viewed marks in localStorage; the runs list reads its badges from them. */
export const reviewMarks = new ReviewMarks();
/** The open review; its `context` signal is what the Review Buddy reads. */
export const review = new ReviewStore(api, reviewMarks);
/** The open PR's Review Buddy; it reads the review's selection as the context of each message. */
export const buddy = new BuddyStore(api, () => review.context.value);
export { api };
