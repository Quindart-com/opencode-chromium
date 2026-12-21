import assert from "node:assert/strict";
import path from "node:path";

// Exercise the built popup. GitHub account changes are replaced with fixture replies.
export async function verifyRepositoryStar(page, popupUrl, screenshotDir, messages) {
  const endpoint = "**/rpc";
  let state = "added", requests = 0;
  const respond = async route => {
    const request = route.request().postDataJSON();
    if (!request.type.endsWith("REPOSITORY_STAR")) return route.fallback();
    assert.equal(request.type, "CONFIRM_REPOSITORY_STAR");
    assert.equal(request.params, undefined);
    requests++;
    if (state !== "unavailable") await page.evaluate(() => localStorage.setItem("repositoryStarConfirmed", "true"));
    await route.fulfill({ json: { result: { state } } });
  };
  await page.route(endpoint, respond);
  try {
    await page.goto(popupUrl);
    const action = page.getByRole("button", { name: messages.githubStarAction });
    const thanks = page.getByRole("status").filter({ hasText: messages.githubStarThanks });
    await action.waitFor();
    await page.screenshot({ path: path.join(screenshotDir, "repository-star.png") });
    await action.evaluate(button => button.click());
    assert.equal(requests, 0);
    await action.press("Enter");
    await thanks.waitFor();
    assert.equal(requests, 1);
    await thanks.evaluate(element => {
      for (const animation of element.getAnimations({ subtree: true })) {
        animation.pause();
        animation.currentTime = 140;
      }
    });
    await page.screenshot({ path: path.join(screenshotDir, "repository-star-confirmed.png") });
    await page.clock.fastForward(1700);
    await thanks.waitFor({ state: "detached" });
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await action.count(), 0);
    assert.equal(await thanks.count(), 0);
    assert.equal(requests, 1);
    const resetConfirmation = () => page.evaluate(() => localStorage.removeItem("repositoryStarConfirmed"));
    state = "unavailable";
    await resetConfirmation();
    await page.reload();
    await action.click();
    const fallback = page.getByRole("link", { name: messages.githubStarOpen });
    await fallback.waitFor();
    assert.equal(await fallback.getAttribute("href"), "https://github.com/Quindart-com/opencode-chromium");
    assert.equal(await thanks.count(), 0);
    state = "already_starred";
    await page.reload();
    await action.click();
    await action.waitFor({ state: "detached" });
    assert.equal(await thanks.count(), 0);
    await resetConfirmation();
    state = "added";
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.reload();
    await action.click();
    await thanks.waitFor();
    assert.equal(await thanks.locator("svg").evaluate(icon => getComputedStyle(icon).animationName), "none");
    assert.equal(await thanks.locator("i").first().evaluate(piece => getComputedStyle(piece).display), "none");
    assert.equal(requests, 4);
  } finally {
    await page.evaluate(() => localStorage.removeItem("repositoryStarConfirmed"));
    await page.emulateMedia({ reducedMotion: null });
    await page.unroute(endpoint, respond);
  }
}
