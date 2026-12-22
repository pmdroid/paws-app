import type { Page } from "@playwright/test";
import {
  fullStatusFixture,
  issueList,
  issueResource,
  mergeQueueOf,
  overviewOf,
  questionReaders,
  type FullStatus,
} from "../../src/dashboard/test/fixtures";

export interface Screen {
  /** File name of the picture, unique across screens: lower case words joined by dashes. */
  name: string;
  /** Address under `/dashboard`, such as `/merge-queue`. */
  path: string;
  /**
   * What each GET address answers, with its query or, for every query, without. The fixture server
   * answers every address not listed.
   */
  api?: Record<string, unknown>;
  /** SVG pictures by address, for pages that show stored files. */
  pictures?: Record<string, string>;
  /** The time the page thinks it is. */
  now?: string;
  /** Viewport widths; every width is 900 pixels high. */
  widths?: number[];
  /** Something the page shows once it is ready. */
  ready?: string;
  /** What a person does before the picture is taken, such as opening a row. */
  act?(page: Page): Promise<void>;
}

export const SCREEN_NOW = "2026-10-09T22:15:00.000Z";

/** What the status addresses answer when the dashboard holds `full`. */
export function statusApi(full: FullStatus = fullStatusFixture()): Record<string, unknown> {
  const readers = questionReaders(full);
  return {
    "/api/overview": overviewOf(full),
    "/api/issues": issueList(full),
    "/api/merge-queue": mergeQueueOf(full),
    "/api/questions": readers.questions(),
    ...Object.fromEntries(
      full.questions.map((question) => [
        `/api/questions/${question.id}`,
        readers.question(question.id),
      ]),
    ),
    ...Object.fromEntries(
      full.items.map((item) => [`/api/issues/${item.id}`, issueResource(full, item.id)]),
    ),
  };
}
