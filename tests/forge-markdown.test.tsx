import { expect, open, test } from "nsh/test";

test("forge renders disclosure summaries and image descriptions without fetching resources", async () => {
  const app = await open("./forge-markdown.harness.tsx", {
    width: 700, height: 820,
    network: {
      "GET https://images.invalid/badge": { error: "offline" },
      "GET https://images.invalid/tracker": { error: "offline" },
      "GET https://images.invalid/photo": { error: "offline" },
      "GET https://links.invalid/out": { error: "offline" },
    },
  });
  try {
    await app.waitFor("id:review");
    const text = app.texts("id:review").join(" ");
    for (const label of ["One follow-up", "Minor", "Update docs", "Photo", "Diagram", "Local link", "Website", "<details>example code</details>"]) {
      expect(text).toContain(label);
    }
    for (const tag of ["<summary>", "private template", "<picture>", "do_not_run", "file://", "https://"]) {
      expect(text).not.toContain(tag);
    }
    expect(app.requests()).toHaveLength(0);
  } finally { app.dispose(); }
});
