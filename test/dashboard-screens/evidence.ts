import type {
  EvidenceListResponse,
  EvidenceMetadataResponse,
  StatusEvidence,
  StatusEvidenceUpload,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const PROJECT = { name: "Acme", team: "ENG", repo: "acme/platform", workspace: "Acme" };
const MINUTE = 60_000;

/* Why: A made-up export page, drawn so that no real screen is in the pictures. */
function drawing(options: { width: number; button: string; rows: number; dark?: boolean }): string {
  const { width, button, rows, dark } = options;
  const height = Math.round(width === 390 ? 700 : width * 0.5625);
  const [paper, line, ink, soft] = dark
    ? ["#16161a", "#2c2c33", "#ececf1", "#5c5c68"]
    : ["#ffffff", "#e4e4ea", "#26262c", "#b4b4c0"];
  const edge = width === 390 ? 20 : 80;
  const inner = width - edge * 2;
  const row = (index: number) => {
    const y = 190 + index * 56;
    return `<path d="M${edge} ${y + 38}h${inner}" stroke="${line}"/><circle cx="${edge + 10}" cy="${y + 10}" r="7" fill="${index === 0 ? "#b86e00" : "#2b9a5f"}"/><rect x="${edge + 32}" y="${y + 4}" width="${inner * (0.28 + ((index * 7) % 5) / 25)}" height="12" rx="3" fill="${soft}"/><rect x="${width - edge - 60}" y="${y + 4}" width="60" height="12" rx="3" fill="${line}"/>`;
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="sans-serif"><rect width="${width}" height="${height}" fill="${paper}"/><path d="M0 64h${width}" stroke="${line}"/><rect x="${edge}" y="24" width="16" height="16" rx="4" fill="#5b5bd6"/><text x="${edge + 26}" y="38" font-size="16" fill="${ink}">Acme exports</text><text x="${edge}" y="130" font-size="24" font-weight="600" fill="${ink}">Exports</text><rect x="${width - edge - 120}" y="106" width="120" height="34" rx="6" fill="${button}"/><text x="${width - edge - 60}" y="128" font-size="14" text-anchor="middle" fill="#ffffff">New export</text>${Array.from({ length: rows }, (_, index) => row(index)).join("")}</svg>`;
}

const DRAWINGS = [
  { width: 1280, button: "#5b5bd6", rows: 8 },
  { width: 390, button: "#5b5bd6", rows: 7 },
  { width: 1280, button: "#5b5bd6", rows: 8, dark: true },
  { width: 1280, button: "#5b5bd6", rows: 0 },
];

type Row = [
  itemId: string,
  displayName: string,
  checkId: string,
  attempt: number,
  headCommit: string,
  minutesAgo: number,
  verdict?: StatusEvidence["verdict"],
];

const ROWS: Row[] = [
  ["ENG-101", "Export list, desktop", "visual-proof", 2, "4b317d5e", 6, "running"],
  ["ENG-101", "Export list, phone", "visual-proof", 2, "4b317d5e", 6, "running"],
  ["ENG-101", "Export list, dark", "visual-proof", 2, "4b317d5e", 7, "running"],
  ["ENG-101", "Export list, no exports yet", "visual-proof", 2, "4b317d5e", 7, "running"],
  ["ENG-101", "Create and download an export.webm", "e2e", 1, "a1c9e072", 72, "rejected"],
  ["ENG-103", "Expired download link", "visual-proof", 1, "0d4e8b16", 118, "accepted"],
  ["ENG-103", "Download link settings", "visual-proof", 1, "0d4e8b16", 119, "accepted"],
  ["ENG-100", "Retention job with a legal hold.webm", "e2e", 3, "77f0c2aa", 160, "exhausted"],
  ["ENG-104", "Admin export table", "visual-proof", 1, "c93ab510", 1500, "blocked"],
  ["ENG-104", "Admin export filters open", "visual-proof", 1, "c93ab510", 1502, "blocked"],
  ["ENG-104", "accessibility.json", "accessibility", 1, "c93ab510", 1510, "accepted"],
  ["ENG-99", "Audit event detail", "visual-proof", 1, "e2205d4f", 4400, "accepted"],
  ["ENG-98", "Sign-in page after the session ends", "visual-proof", 1, "9b1f3c6d", 8700],
];

const upload = (
  state: StatusEvidenceUpload["state"],
  { url = null, error = null }: Partial<StatusEvidenceUpload> = {},
): StatusEvidenceUpload => ({ id: `up-${state}`, state, url, error });

const UPLOADS: Record<string, StatusEvidenceUpload> = {
  "Create and download an export.webm": upload("failed", { error: "The code host is busy." }),
  "Expired download link": upload("confirmed", { url: "https://files.example/1" }),
  "Download link settings": upload("sending"),
  "Retention job with a legal hold.webm": upload("unsupported", {
    error: "The file is over the code host's limit.",
  }),
  "Admin export table": upload("uncertain", { error: "The upload broke off." }),
  "Admin export filters open": upload("waiting"),
};

const EVIDENCE: StatusEvidence[] = ROWS.map(
  ([itemId, displayName, checkId, attempt, headCommit, minutesAgo, verdict], index) => {
    const video = displayName.endsWith(".webm");
    const report = displayName.endsWith(".json");
    return {
      id: `01JBEVIDENCE00000000000${String(index).padStart(3, "0")}`,
      itemId,
      runId: "r-101",
      checkId,
      attempt,
      kind: video ? "video" : report ? "report" : "image",
      mediaType: video ? "video/webm" : report ? "application/json" : "image/png",
      displayName: video || report ? displayName : `${displayName}.png`,
      sizeBytes: 84_000 + index * 31_000 + (video ? 4_200_000 : 0),
      headCommit: headCommit.padEnd(40, "0"),
      publishedAt: new Date(Date.parse(SCREEN_NOW) - minutesAgo * MINUTE).toISOString(),
      publisher: index % 4 === 3 ? "Codex" : "Claude",
      ...(verdict ? { verdict } : {}),
      ...(UPLOADS[displayName] ? { upload: UPLOADS[displayName] } : {}),
    };
  },
);
const SHOWN = EVIDENCE.slice(0, DRAWINGS.length);

const list = (evidence: StatusEvidence[]): EvidenceListResponse => ({
  source: "live",
  generatedAt: SCREEN_NOW,
  project: PROJECT,
  evidence: evidence.toReversed(),
});
const file: EvidenceMetadataResponse = {
  source: "live",
  generatedAt: SCREEN_NOW,
  project: PROJECT,
  evidence: SHOWN[0]!,
  related: SHOWN.toReversed(),
};
const gone: StatusEvidence = {
  ...EVIDENCE.find((entry) => entry.upload?.state === "confirmed")!,
  copyDeletedAt: SCREEN_NOW,
};
const report = EVIDENCE.find((entry) => entry.kind === "report")!;
const pictures = Object.fromEntries(
  EVIDENCE.filter((entry) => entry.kind === "image").map((entry, index) => [
    `/api/evidence/${entry.id}`,
    drawing(DRAWINGS[index % DRAWINGS.length]!),
  ]),
);
const api = statusApi();

function reviewApi(): Record<string, unknown> {
  const full = fullStatusFixture();
  full.generatedAt = SCREEN_NOW;
  const run = full.runs.find((entry) => entry.itemId === "ENG-101")!;
  const item = full.items.find((entry) => entry.id === "ENG-101")!;
  const [desktop, phone, earlier] = SHOWN;
  const at = (minutesAgo: number) =>
    new Date(Date.parse(SCREEN_NOW) - minutesAgo * MINUTE).toISOString();
  const asked = (files: StatusEvidence[]) => ({
    question: "Do the changed screens look right?",
    draw: true,
    items: files.map(({ id, displayName }) => ({
      kind: "image" as const,
      title: displayName,
      evidenceId: id,
    })),
  });
  item.owner = "Aisha Khan";
  item.visualReviews = [
    {
      questionId: "q-1",
      checkId: "visual-proof",
      round: 1,
      state: "changes_requested",
      evidenceIds: [earlier!.id],
      commit: "a1c9e072".padEnd(40, "0"),
      askedAt: at(80),
      answeredBy: "Aisha Khan",
      answeredAt: at(72),
      feedback: "Put New export on the right, level with the heading.",
      marks: [{ id: "mark-1", evidenceId: earlier!.id }],
      approval: asked([earlier!]),
    },
    {
      questionId: "q-2",
      checkId: "visual-proof",
      round: 2,
      state: "waiting",
      evidenceIds: [desktop!.id, phone!.id],
      commit: desktop!.headCommit,
      askedAt: at(6),
      answeredBy: null,
      answeredAt: null,
      feedback: null,
      approval: asked([desktop!, phone!]),
    },
  ];
  full.evidence = SHOWN.slice(0, 3).map((entry) => ({ ...entry, runId: run.id }));
  full.questions = [
    {
      id: "q-2",
      itemId: item.id,
      runId: run.id,
      title: "Visual review: accept, or describe the changes you want.",
      body: "Visual review: accept, or describe the changes you want.",
      context: "",
      kind: "decision",
      urgency: "blocking",
      options: ["Accept", "Request changes"],
      recommendedOption: null,
      answerable: false,
      askedAt: at(6),
      claimedBy: null,
      links: [],
      linkAsk: {
        kind: "screenshots",
        head: desktop!.headCommit,
        title: "The screens of 4b317d5 need your visual review.",
        detail: "2 changed screens for visual-proof.",
        link: "https://paws.example/dashboard/issues/ENG-101#visual-review",
      },
    },
  ];
  return statusApi(full);
}
const review = {
  path: "/issues/ENG-101#visual-review",
  api: reviewApi(),
  pictures: { ...pictures, "/api/evidence/mark-1": drawing(DRAWINGS[2]!) },
  ready: "#visual-review h2",
};

export default [
  {
    name: "evidence",
    path: "/evidence",
    api: { ...api, "/api/evidence": list(EVIDENCE) },
    pictures,
  },
  { name: "evidence-empty", path: "/evidence", api: { ...api, "/api/evidence": list([]) } },
  {
    name: "evidence-file",
    path: `/evidence/${SHOWN[0]!.id}`,
    api: { ...api, [`/api/evidence/${SHOWN[0]!.id}/metadata`]: file },
    pictures,
  },
  {
    name: "evidence-report",
    path: `/evidence/${report.id}`,
    api: {
      ...api,
      [`/api/evidence/${report.id}/metadata`]: { ...file, evidence: report, related: [report] },
    },
  },
  {
    name: "evidence-deleted-copy",
    path: `/evidence/${gone.id}`,
    api: {
      ...api,
      [`/api/evidence/${gone.id}/metadata`]: { ...file, evidence: gone, related: [gone] },
    },
  },
  { name: "evidence-no-access", path: "/evidence/01JBEVIDENCE00000000000999", api },
  {
    ...review,
    name: "visual-review",
    act: async (page) =>
      await page.evaluate("document.querySelector('#visual-review').scrollIntoView()"),
  },
  {
    ...review,
    name: "review-draw",
    act: async (page) => {
      await page.locator("[data-review-shot]").first().click();
      const box = (await page.locator("dialog.review-draw canvas").boundingBox())!;
      const point = (x: number, y: number) =>
        [box.x + box.width * x, box.y + box.height * y] as const;
      await page.mouse.move(...point(0.82, 0.12));
      await page.mouse.down();
      for (const [x, y] of [
        [0.96, 0.12],
        [0.96, 0.22],
        [0.82, 0.22],
        [0.82, 0.12],
      ] as const)
        await page.mouse.move(...point(x, y), { steps: 5 });
      await page.mouse.up();
    },
  },
] satisfies Screen[];
