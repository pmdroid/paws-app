import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createStorageSettings } from "./storage-settings";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const ENGINE = "http://127.0.0.1:8787";
const S3 = {
  kind: "s3",
  source: "settings",
  bucket: "paws-evidence",
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  accessKeyId: "TEST-EXAMPLE-KEY-7Q",
  hasSecretAccessKey: true,
  hasSessionToken: false,
  closeoutLogRetentionDays: 30,
};

type Page = {
  root: HTMLElement;
  bar: () => HTMLElement;
  puts: Record<string, unknown>[];
  click: (selector: string) => Promise<void>;
  type: (selector: string, value: string) => Promise<void>;
  send: (type: "submit" | "reset") => Promise<void>;
};

async function withPage(
  answer: (method: string, path: string, body: unknown) => Response,
  body: (page: Page) => Promise<void>,
) {
  const window = new Window({ url: `${ENGINE}/dashboard/workspace/storage` });
  const globals = ["window", "document", "Element", "HTMLElement", "Event"] as const;
  const saved = globals.map((name) => globalThis[name]);
  const realFetch = globalThis.fetch;
  const puts: Record<string, unknown>[] = [];
  try {
    for (const name of globals)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
      const sent = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (init?.method === "PUT") puts.push(sent);
      return answer(init?.method ?? "GET", new URL(String(url)).pathname, sent);
    }) as typeof fetch;
    window.document.body.innerHTML = '<main id="root"></main><div id="page-chrome"></div>';
    const root = window.document.querySelector("#root") as unknown as HTMLElement;
    const event = (type: string) =>
      new window.Event(type, { bubbles: true, cancelable: true }) as unknown as Event;
    createStorageSettings().mount(root, ENGINE);
    await settleReactWork();
    await body({
      root,
      puts,
      bar: () => window.document.querySelector("#page-chrome") as unknown as HTMLElement,
      click: async (selector) => {
        root.querySelector<HTMLButtonElement>(selector)!.click();
        await settleReactWork();
      },
      type: async (selector, value) => {
        const field = root.querySelector<HTMLInputElement>(selector)!;
        field.value = value;
        field.dispatchEvent(event("input"));
        field.dispatchEvent(event("change"));
        await settleReactWork();
      },
      send: async (type) => {
        root.querySelector("form")!.dispatchEvent(event(type));
        await settleReactWork();
      },
    });
  } finally {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    globals.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
}

test("connection checks display body failures at HTTP 200 and allow a successful retry", async () => {
  let ok = false;
  await withPage(
    (_method, path) =>
      Response.json(
        path.endsWith("/check") ? { ok, ...(ok ? {} : { error: "Access denied to bucket" }) } : S3,
      ),
    async ({ root, click }) => {
      await click('[data-storage="check"]');
      expect(root.querySelector('[role="alert"]')?.textContent).toBe("Access denied to bucket");
      expect(root.textContent).not.toContain("Connection OK.");
      ok = true;
      await click('[data-storage="check"]');
      expect(root.querySelector('[role="alert"]')).toBeNull();
      expect(root.textContent).toContain("Connection OK.");
    },
  );
});

test("a storage field set by the environment is read-only and the save leaves it out", async () => {
  const held = { source: "environment", variable: "PAWS_S3_SECRET_ACCESS_KEY" };
  const storage = {
    ...S3,
    source: "environment",
    bucket: "env-bucket",
    closeoutLogRetentionDays: 0,
    sources: {
      bucket: { source: "environment", variable: "PAWS_S3_BUCKET" },
      secretAccessKey: held,
      region: { source: "settings" },
    },
  };
  await withPage(
    () => Response.json(storage),
    async ({ root, puts, click, send }) => {
      const input = (key: string) => root.querySelector<HTMLInputElement>(`#storage-${key}`)!;
      expect(input("bucket").readOnly).toBe(true);
      expect(input("bucket").value).toBe("env-bucket");
      expect(input("bucket").parentElement?.textContent).toContain(
        "Set by PAWS_S3_BUCKET in the service environment",
      );
      expect(root.textContent).toContain(
        "Set by PAWS_S3_SECRET_ACCESS_KEY in the service environment",
      );
      expect(input("region").readOnly).toBe(false);
      expect(input("region").closest("fieldset")?.disabled).toBe(false);
      expect(root.querySelector<HTMLSelectElement>("#storage-kind")?.disabled).toBe(true);
      await click('[data-storage="replace"]');
      expect(input("secretAccessKey").readOnly).toBe(true);
      expect(input("accessKeyId").readOnly).toBe(false);
      await send("submit");
      expect(puts).toEqual([
        {
          kind: "s3",
          endpoint: "https://s3.example.com",
          region: "us-east-1",
          accessKeyId: "TEST-EXAMPLE-KEY-7Q",
          closeoutLogRetentionDays: 0,
        },
      ]);
    },
  );
});

test("credentials the environment holds can't be replaced on the page", async () => {
  const held = { source: "environment", variable: "PAWS_S3_ACCESS_KEY_ID" };
  await withPage(
    () =>
      Response.json({
        ...S3,
        sources: { accessKeyId: held, secretAccessKey: held, sessionToken: held },
      }),
    async ({ root }) => {
      expect(root.querySelector('[data-storage="replace"]')).toBeNull();
      expect(root.querySelectorAll("[data-env-source]")).toHaveLength(1);
    },
  );
});

test("the page shows that credentials are saved, and replacing them waits for Save", async () => {
  await withPage(
    (method, _path, body) =>
      Response.json(method === "PUT" ? { ...S3, ...(body as object), restartRequired: true } : S3),
    async ({ root, bar, puts, click, type, send }) => {
      expect(Array.from(root.querySelectorAll("h2"), (heading) => heading.textContent)).toEqual([
        "Destination",
        "Retention",
      ]);
      expect(root.textContent).toContain("Access key TEST…7Q · secret set");
      expect(root.querySelector("#storage-secretAccessKey")).toBeNull();
      await type("#storage-days", "14");
      await click('[data-storage="replace"]');
      expect(root.querySelector<HTMLInputElement>("#storage-days")!.value).toBe("14");
      await type("#storage-secretAccessKey", "new-value");
      await click('[data-storage="keep"]');
      expect(root.querySelector("#storage-secretAccessKey")).toBeNull();
      await send("submit");
      expect(puts[0]).toEqual({
        kind: "s3",
        bucket: "paws-evidence",
        endpoint: "https://s3.example.com",
        region: "us-east-1",
        accessKeyId: "TEST-EXAMPLE-KEY-7Q",
        closeoutLogRetentionDays: 14,
      });
      expect(bar().textContent).toContain("Storage settings saved.");
      expect(root.textContent).toContain("Restart Paws to apply the storage settings.");
      await click('[data-storage="replace"]');
      await type("#storage-secretAccessKey", "new-value");
      expect(bar().textContent).not.toContain("Storage settings saved.");
      await send("submit");
      expect(puts[1]).toMatchObject({ secretAccessKey: "new-value" });
      expect(root.querySelector("#storage-secretAccessKey")).toBeNull();
      expect(root.innerHTML).not.toContain("new-value");
    },
  );
});

test("a new bucket asks for the secret again before anything is sent", async () => {
  await withPage(
    () => Response.json(S3),
    async ({ root, bar, puts, type, send }) => {
      await type("#storage-bucket", "other-bucket");
      await send("submit");
      expect(puts).toHaveLength(0);
      expect(bar().querySelector('[role="alert"]')?.textContent).toBe(
        "Enter the secret access key again to use a new endpoint or bucket.",
      );
      expect(root.ownerDocument.activeElement?.id).toBe("storage-secretAccessKey");
      await type("#storage-secretAccessKey", "new-value");
      await send("submit");
      expect(puts[0]).toMatchObject({ bucket: "other-bucket", secretAccessKey: "new-value" });
    },
  );
});

test("Discard changes brings the saved values back and a failed save keeps the edits", async () => {
  await withPage(
    (method) =>
      method === "PUT"
        ? Response.json({ error: "Storage settings could not be saved" }, { status: 503 })
        : Response.json({ ...S3, kind: "local", bucket: null, closeoutLogRetentionDays: 14 }),
    async ({ root, bar, type, send }) => {
      const days = () => root.querySelector<HTMLInputElement>("#storage-days")!.value;
      expect(root.querySelector("#storage-bucket")).toBeNull();
      expect(root.querySelector('[data-storage="check"]')).toBeNull();
      await type("#storage-days", "7");
      await send("submit");
      expect(bar().querySelector('[role="alert"]')?.textContent).toBe(
        "Storage settings could not be saved",
      );
      expect(days()).toBe("7");
      await type("#storage-kind", "s3");
      expect(root.querySelector("#storage-bucket")).not.toBeNull();
      await send("reset");
      expect(days()).toBe("14");
      expect(root.querySelector("#storage-bucket")).toBeNull();
      expect(bar().querySelector('[role="alert"]')).toBeNull();
    },
  );
});

test("a failed load offers another try and shows no save bar", async () => {
  let down = true;
  await withPage(
    () =>
      down ? Response.json({ error: "Paws is restarting." }, { status: 503 }) : Response.json(S3),
    async ({ root, bar, click }) => {
      expect(root.querySelector('[role="alert"]')?.textContent).toBe("Paws is restarting.");
      expect(bar().querySelector("#storage-save")).toBeNull();
      down = false;
      await click('[data-storage="reload"]');
      expect(root.querySelector('[role="alert"]')).toBeNull();
      expect(bar().querySelector("#storage-save")).not.toBeNull();
    },
  );
});
