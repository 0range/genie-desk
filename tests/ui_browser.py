# /// script
# dependencies = ["playwright>=1.50,<2"]
# ///
"""Run with an installed Chrome: uv run tests/ui_browser.py --channel chrome."""

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


DOCS = Path(__file__).resolve().parents[1] / "docs"

# Only the loopback browser route receives this transport. The public page, styles,
# application module, fonts and images are served directly from the shipping directory.
FIXTURE = """
const goal = {id:'fixture', title:'Проверочная цель', group:'', status:'Не начата',
  step:'Проверочный шаг', due:'', action:'owner', version:'1', url:''};
window.fixture = {reads:0, save:null, finishLogout:null};
export async function connect() { return true; }
export function sessionExpiresAt() { return Date.now() + 3600000; }
export function disconnect() {
  return new Promise(resolve => { window.fixture.finishLogout = resolve; });
}
export async function request(operation, payload) {
  if (operation === 'snapshot') {
    window.fixture.reads++;
    return {goals:[{...goal}], wishes:[], updated_at:new Date().toISOString()};
  }
  if (operation === 'save') {
    window.fixture.save = payload;
    Object.assign(goal, payload.changes, {version:'2'});
    return {message:'Сохранено в Notion.'};
  }
  throw Error('Unexpected fixture operation');
}
"""


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def run(channel):
    handler = partial(QuietHandler, directory=DOCS)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as playwright:
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        browser = playwright.chromium.launch(channel=channel)
        try:
            page = browser.new_page(viewport={"width": 390, "height": 844})
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("console", lambda item: errors.append(item.text) if item.type == "error" else None)
            page.goto(origin)
            expect(page.get_by_role("link", name="Открыть Джинна в Telegram")).to_have_attribute(
                "href", "https://t.me/my_assistant_os_master_bot?start=web"
            )
            ids = page.locator("[id]").evaluate_all("(items) => items.map(item => item.id)")
            assert len(ids) == len(set(ids)), "Duplicate DOM ids can hide controls behind SVG symbols"

            page.route(origin + "/transport.js", lambda route: route.fulfill(
                content_type="text/javascript", body=FIXTURE
            ))
            page.reload()
            goal = page.get_by_role("button", name="Проверочная цель")
            expect(goal).to_be_visible()
            page.get_by_role("button", name="Обновить", exact=True).click()
            page.wait_for_function("window.fixture.reads === 2")
            goal.click()
            page.get_by_label("Ближайший шаг", exact=True).fill("Изменённый шаг")
            page.get_by_role("button", name="Сохранить в Notion").click()
            expect(page.locator("#activity")).to_contain_text("Сохранено в Notion")
            expect(page.locator("#goal-list")).to_contain_text("Изменённый шаг")
            assert page.evaluate("window.fixture.save") == {
                "id": "fixture", "version": "1", "changes": {"step": "Изменённый шаг"}
            }

            for delivered in [False, True]:
                if delivered:
                    page.reload()
                    expect(goal).to_be_visible()
                page.get_by_role("button", name="Выйти").click()
                expect(page.get_by_text("Завершаю сеанс…")).to_be_visible()
                expect(page.locator("#goal-list")).to_be_empty()
                assert "Проверочная цель" not in page.locator("body").text_content()
                page.evaluate("delivered => window.fixture.finishLogout(delivered)", delivered)
                expected = "Запрос на закрытие сеанса принят" if delivered else "/web_sessions"
                expect(page.locator("#entry-notice")).to_contain_text(expected)
            assert not errors, errors
        finally:
            browser.close()
            server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", help="Installed browser channel, e.g. chrome. Defaults to Playwright Chromium.")
    run(parser.parse_args().channel)
    print("Browser UI regression passed.")
