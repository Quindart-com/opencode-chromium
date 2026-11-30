import assert from "node:assert/strict";
import path from "node:path";

// Exercise the built popup. GitHub account changes are replaced with fixture replies.
export async function verifyRepositoryStar(page, popupUrl, screenshotDir, messages) {
  const endpoint = "**/rpc";
  const account = "example-contributor";
  let state = "unstarred", writes = 0, accept = true;
  const respond = async route => {
    const request = route.request().postDataJSON();
    if (!["GET_REPOSITORY_STAR", "ADD_REPOSITORY_STAR"].includes(request.type)) return route.fallback();
    if (request.type === "ADD_REPOSITORY_STAR") {
      assert.equal(request.params.account, account);
      writes++;
      if (accept) state = "starred";
    }
    await route.fulfill({ json: { result: { account, state } } });
  };
  await page.route(endpoint, respond);
  try {
    await page.goto(popupUrl);
    const action = page.getByRole("button", { name: messages.githubStarAs.replace("$1", account) });
    const thanks = page.getByRole("status").filter({ hasText: messages.githubStarThanks });
    await action.waitFor();
    await page.screenshot({ path: path.join(screenshotDir, "repository-star.png") });
    await action.evaluate(button => button.click());
    assert.equal(writes, 0);
    await action.press("Enter");
    await thanks.waitFor();
    assert.equal(writes, 1);
    await thanks.evaluate(element => {
      for (const animation of element.getAnimations({ subtree: true })) {
        animation.pause();
        animation.currentTime = 140;
      }
    });
    await page.screenshot({ path: path.join(screenshotDir, "repository-star-confirmed.png") });
    await thanks.waitFor({ state: "detached" });
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await action.count(), 0);
    assert.equal(await thanks.count(), 0);
    state = "unavailable";
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await action.count(), 0);
    state = "unstarred";
    accept = false;
    await page.reload();
    await action.click();
    const fallback = page.getByRole("link", { name: messages.githubStarOpen });
    await fallback.waitFor();
    assert.equal(await fallback.getAttribute("href"), "https://github.com/Quindart-com/opencode-chromium");
    assert.equal(await thanks.count(), 0);
    // GitHub accepted a star while the popup was closed. A fresh popup should
    // celebrate the pending action once, then stay quiet on subsequent opens.
    state = "starred";
    await page.reload();
    await thanks.waitFor();
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await thanks.count(), 0);
    accept = true;
    state = "unstarred";
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.reload();
    await action.click();
    await thanks.waitFor();
    assert.equal(await thanks.locator("svg").evaluate(icon => getComputedStyle(icon).animationName), "none");
    assert.equal(await thanks.locator("i").first().evaluate(piece => getComputedStyle(piece).display), "none");
    assert.equal(writes, 3);
  } finally {
    await page.emulateMedia({ reducedMotion: null });
    await page.unroute(endpoint, respond);
  }
}
