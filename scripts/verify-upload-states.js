import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

// A synthetic receipt exercises the same local raster preview as a native-host response.
function receiptPreview() {
  const png = new PNG({ width: 54, height: 50 });
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const line = x >= 8 && ((x < 44 && y === 11) || (x < 39 && y === 19) || (x < 35 && y === 27));
    png.data.set(line ? [99, 114, 128, 255] : [215, 219, 225, 255], (y * png.width + x) * 4);
  }
  return "data:image/png;base64," + PNG.sync.write(png).toString("base64");
}

export async function verifyUploadStates(context, origin) {
  const output = path.resolve("reports", "upload-review");
  fs.mkdirSync(output, { recursive: true });
  const files = [
    { name: "receipt.png", path: "/fixtures/receipt.png", size: 148000, preview: receiptPreview() },
    { name: "invoice.pdf", path: "/fixtures/Documents/invoice.pdf", size: 88000 },
  ];
  for (const lang of fs.readdirSync("extension/_locales")) {
    const catalog = JSON.parse(fs.readFileSync(`extension/_locales/${lang}/messages.json`, "utf8"));
    const messages = Object.fromEntries(Object.entries(catalog).map(([key, value]) => [key, value.message]));
    const page = await context.newPage();
    await page.addInitScript(({ lang, messages, files }) => {
      globalThis.chrome = {
        i18n: { getUILanguage: () => lang, getMessage: (key, sub) => messages[key]?.replace("$1", sub) },
        runtime: { sendMessage: async message => {
          if (message.type === "GET_UPLOAD_REQUEST") {
            await new Promise(resolve => { window.loadReview = resolve; });
            return { result: { destination: "https://uploads.example.com", expiresAt: Date.now() + 60_000, files } };
          }
          window.decision = message.allow;
          return new Promise(resolve => { window.finishDecision = resolve; });
        } },
      };
    }, { lang, messages, files });
    for (const width of [320, 500, 1280]) {
      await page.setViewportSize({ width, height: width === 500 ? 540 : 800 });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(origin + "/upload-confirm.html?token=fixture");
      await page.getByText(messages.uploadLoading, { exact: true }).waitFor();
      if (lang === "en" && width === 500) await page.screenshot({ path: path.join(output, "loading.png") });
      await page.evaluate(() => window.loadReview());
      const cancel = page.getByRole("button", { name: messages.uploadCancel });
      const allow = page.getByRole("button", { name: messages.uploadAllow });
      await cancel.waitFor();
      assert.equal(await cancel.evaluate(el => el === document.activeElement), true);
      assert.equal(await page.locator("html").getAttribute("lang"), lang.replace("_", "-"));
      await page.getByRole("img", { name: messages.uploadPreview.replace("$1", files[0].name) }).evaluate(img => img.decode());
      const shot = (name) => page.screenshot({ path: path.join(output, name + ".png"), fullPage: true });
      if (lang === "en") await shot("ready-" + width);
      const location = page.locator("summary").last();
      await location.focus();
      await page.keyboard.press("Space");
      await page.getByText(files[1].path, { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      if (lang === "en" && width === 500) await shot("expanded");
      await page.keyboard.press("Space");
      await allow.press("Enter");
      await page.getByRole("button", { name: messages.uploadSaving }).waitFor();
      assert.equal(await cancel.isDisabled(), true);
      assert.equal(await page.evaluate(() => window.decision), true);
      if (lang === "en" && width === 500) await shot("saving");
      await page.evaluate(() => window.finishDecision({ error: "Fixture storage failure" }));
      await page.getByRole("alert").filter({ hasText: messages.uploadDecisionFailed }).waitFor();
      assert.equal(await allow.isDisabled(), true);
      assert.equal(await cancel.evaluate(el => el === document.activeElement), true);
      if (lang === "en" && width === 500) await shot("save-failed");
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => window.decision), false);
      await page.evaluate(() => window.finishDecision({ error: "expired", code: "UPLOAD_REQUEST_UNAVAILABLE" }));
      await page.getByRole("button", { name: messages.uploadClose }).waitFor();
      assert.equal(await allow.count(), 0);
      assert.equal(await page.locator(".attachments").count(), 0);
      if (lang === "en" && width === 500) await shot("expired");
    }
    await page.clock.install();
    await page.goto(origin + "/upload-confirm.html?token=fixture");
    await page.getByText(messages.uploadLoading, { exact: true }).waitFor();
    await page.evaluate(() => window.loadReview());
    await page.getByRole("button", { name: messages.uploadCancel }).waitFor();
    await page.clock.fastForward(60_001);
    await page.getByRole("button", { name: messages.uploadClose }).waitFor();
    assert.equal(await page.locator(".attachments").count(), 0);
    await page.close();
  }
}
