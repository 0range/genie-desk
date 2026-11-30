# /// script
# dependencies = ["playwright>=1.50,<2"]
# ///
"""Run with an installed Chrome: uv run tests/ui_browser.py --channel chrome."""

import argparse
from datetime import datetime, timedelta, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright


DOCS = Path(__file__).resolve().parents[1] / "docs"

# Only the loopback browser route receives this transport. The public page, styles,
# application module, fonts and images are served directly from the shipping directory.
FIXTURE = """
const future = new Date(Date.now() + 86400000);
future.setHours(12, 0, 0, 0);
function goal(id, title, fields = {}) {
  return {id, title, step:'Проверочный шаг', status:'Не начата', action:'owner',
    version:'1', url:'https://www.notion.so/fixture', ...fields};
}
const goals = [
  goal('fixture', 'Проверочная цель'),
  goal('linked', 'Связанная цель', {status:'В работе', action:'genie', wish_id:7}),
  goal('later', 'Отложенная цель', {status:'Жду', action:'remind', remind_at:future.toISOString()}),
  goal('unknown', 'Цель без подсказки', {action:''}),
  goal('closed', 'Закрытая цель', {status:'Сделана'}),
  goal('obsolete', 'Неактуальная цель', {status:'Не актуальна'})
];
const wishes = [{id:7, title:'Проверочное желание', status:'На проверке', summary:'Результат',
  reviewable:true, version:'w1'}];
window.fixture = {reads:0, writes:[], conflict:false, finishLogout:null};
export async function connect() { return true; }
export function sessionExpiresAt() { return Date.now() + 3600000; }
export function disconnect() {
  return new Promise(resolve => { window.fixture.finishLogout = resolve; });
}
export async function request(operation, payload) {
  if (operation === 'snapshot') {
    window.fixture.reads++;
    if (window.fixture.holdRead) await new Promise(resolve => { window.fixture.releaseRead = resolve; });
    return structuredClone({goals, wishes, updated_at:new Date().toISOString()});
  }
  window.fixture.writes.push({operation, payload});
  if (operation === 'wish_decision') {
    const wish = wishes.find(item => item.id === payload.id);
    wish.reviewable = false;
    return {message:'Результат принят.'};
  }
  const item = goals.find(goal => goal.id === payload.id);
  if (window.fixture.conflict || item.version !== payload.version) {
    window.fixture.conflict = false;
    item.version = String(Number(item.version) + 1);
    throw Object.assign(new Error(), {code:'conflict'});
  }
  item.version = String(Number(item.version) + 1);
  if (operation === 'save') {
    Object.assign(item, payload.changes);
    return {message:'Сохранено в Notion.'};
  }
  if (operation === 'advance' && payload.mode === 'remind') {
    item.remind_at = payload.at;
    return {message:'Напоминание установлено.', at:payload.at};
  }
  if (operation === 'advance' && ['genie', 'owner'].includes(payload.mode)) {
    item.status = 'В работе';
    if (payload.mode === 'owner') return {message:'Цель в работе.'};
    if (item.wish_id == null) {
      item.wish_id = 8;
      wishes.push({id:8, title:'Новое желание', status:'В работе', version:'w2'});
    }
    return {message:'Джинн взял цель в работу.', wish_id:item.wish_id};
  }
  throw Error('Unexpected fixture operation');
}
"""


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def goal_row(page, title):
    return page.locator("#goal-list li").filter(has=page.get_by_role("button", name=title, exact=True))


def check_layout(page):
    rows = page.locator("#goal-list .record")
    expect(rows).to_have_count(4)
    for row in rows.all():
        controls = row.get_by_role("group").get_by_role("button")
        expect(controls).to_have_text(["Начать", "Уже сделана", "Напомнить"])
        content = row.locator(".step-preview").bounding_box()
        for control in controls.all():
            bounds = control.bounding_box()
            assert min(bounds["width"], bounds["height"]) >= 44
            assert bounds["y"] >= content["y"] + content["height"] - 1
            assert bounds["x"] >= 0 and bounds["x"] + bounds["width"] <= page.viewport_size["width"]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def verify_actions(page, engine):
    first = goal_row(page, "Проверочная цель")
    linked = goal_row(page, "Связанная цель")
    delayed = goal_row(page, "Отложенная цель")
    dialog = page.get_by_role("dialog")
    start = first.get_by_role("button", name="Начать")
    done = first.get_by_role("button", name="Уже сделана")
    remind = first.get_by_role("button", name="Напомнить")

    start.focus()
    tab = "Tab"
    page.keyboard.press(tab)
    # macOS WebKit can reserve Tab for text fields and Option+Tab for all controls.
    if engine == "webkit" and not done.evaluate("button => document.activeElement === button"):
        tab = "Alt+Tab"
        start.focus()
        page.keyboard.press(tab)
    expect(done).to_be_focused()
    page.keyboard.press(tab)
    expect(remind).to_be_focused()
    start.focus()
    page.keyboard.press("Enter")
    owner = dialog.get_by_role("button", name="Сделаю сам")
    genie = dialog.get_by_role("button", name="Поручить Джинну")
    expect(owner).to_be_focused()
    page.keyboard.press(tab)
    expect(genie).to_be_focused()
    assert page.evaluate("window.fixture.writes") == []
    page.keyboard.press("Escape")
    expect(start).to_be_focused()

    start.click()
    owner.click()
    expect(first).to_contain_text("В работе")
    assert page.evaluate("window.fixture.writes.at(-1)") == {
        "operation": "advance", "payload": {"id": "fixture", "version": "1", "mode": "owner"}
    }
    start.click()
    genie.click()
    jump = page.locator("#activity").get_by_role("button", name="Открыть желание №8")
    expect(jump).to_be_visible()
    expect(first.get_by_role("button", name="Открыть желание №8")).to_be_visible()
    jump.click()
    expect(dialog).to_have_accessible_name("Новое желание")
    page.keyboard.press("Escape")
    page.get_by_role("tab", name="Мои цели").click()
    linked.get_by_role("button", name="Начать").click()
    genie.click()
    expect(page.locator("#activity").get_by_role("button", name="Открыть желание №7")).to_be_visible()
    page.evaluate("window.fixture.holdRead = true")
    page.get_by_role("button", name="Обновить", exact=True).click()
    page.wait_for_function("typeof window.fixture.releaseRead === 'function'")
    linked.get_by_role("button", name="Открыть желание №7").click()
    page.evaluate("() => { window.fixture.holdRead = false; window.fixture.releaseRead(); }")
    expect(dialog).to_have_accessible_name("Проверочное желание")
    page.keyboard.press("Escape")
    page.get_by_role("tab", name="Мои цели").click()

    scheduled = (datetime.now(ZoneInfo("Europe/Moscow")) + timedelta(days=2)).replace(
        hour=17, minute=45, second=0, microsecond=0
    )
    local_time = scheduled.strftime("%Y-%m-%dT%H:%M")
    utc_time = scheduled.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    linked.get_by_role("button", name="Напомнить").tap()
    field = dialog.get_by_label("Дата и время", exact=False)
    field.fill(local_time)
    # A hint of «genie» and an existing wish must not block the scheduler after a conflict.
    page.evaluate("window.fixture.conflict = true")
    schedule = dialog.get_by_role("button", name="Поставить напоминание")
    schedule.click()
    expect(dialog).to_contain_text("Свежая версия получена.")
    expect(field).to_have_value(local_time)
    schedule.click()
    expect(linked.locator(".record-extra")).to_contain_text("17:45")
    assert page.evaluate("window.fixture.writes.at(-1)") == {
        "operation": "advance", "payload": {"id": "linked", "version": "3", "mode": "remind", "at": utc_time}
    }
    delayed.get_by_role("button", name="Напомнить").click()
    assert field.input_value()
    page.keyboard.press("Escape")

    linked.get_by_role("button", name="Уже сделана").click()
    expect(linked).to_have_count(0)
    assert page.evaluate("window.fixture.writes.at(-1)") == {
        "operation": "save", "payload": {"id": "linked", "version": "4", "changes": {"status": "Сделана"}}
    }
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(delayed.get_by_role("button", name="Отложенная цель")).to_be_focused()
    page.get_by_label("Показывать цели").select_option("all")
    status = dialog.get_by_role("combobox", name="Статус в Notion", exact=True)
    save = dialog.get_by_role("button", name="Сохранить в Notion")
    for title in ["Связанная цель", "Закрытая цель", "Неактуальная цель"]:
        closed = goal_row(page, title)
        expect(closed.get_by_role("group")).to_have_count(0)
        closed.get_by_role("button", name=title).click()
        expect(status).to_be_enabled()
        expect(save).to_be_disabled()
        expect(dialog.get_by_role("link", name="Открыть в Notion")).to_be_visible()
        page.keyboard.press("Escape")

    linked.get_by_role("button", name="Связанная цель").click()
    status.select_option("В работе")
    dialog.get_by_label("Ближайший шаг", exact=True).fill("Продолжить работу")
    page.evaluate("window.fixture.conflict = true")
    save.click()
    expect(dialog).to_contain_text("Свежая версия получена")
    expect(status).to_have_value("В работе")
    save.click()
    page.get_by_label("Показывать цели").select_option("active")
    expect(linked).to_contain_text("Продолжить работу")
    expect(linked.get_by_role("group").get_by_role("button")).to_have_text(["Начать", "Уже сделана", "Напомнить"])
    assert page.evaluate("window.fixture.writes.at(-1)") == {
        "operation": "save",
        "payload": {"id": "linked", "version": "6", "changes": {"step": "Продолжить работу", "status": "В работе"}},
    }

    assert not any(write["operation"] == "wish_decision" for write in page.evaluate("window.fixture.writes"))
    page.get_by_role("tab", name="Желания Джинна").click()
    page.get_by_role("button", name="Посмотреть результат").click()
    dialog.get_by_role("button", name="Принять результат").click()
    expect(page.locator("#activity")).to_contain_text("Результат принят.")
    assert page.evaluate("window.fixture.writes.at(-1)") == {
        "operation": "wish_decision", "payload": {"id": 7, "version": "w1", "decision": "accept"}
    }


def run(channel, engine):
    handler = partial(QuietHandler, directory=DOCS)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as playwright:
        Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        browser = getattr(playwright, engine).launch(channel=channel)
        try:
            page = browser.new_page(viewport={"width": 390, "height": 844}, timezone_id="Europe/Moscow", has_touch=True)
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
            for width in [320, 390, 1440]:
                page.set_viewport_size({"width": width, "height": 860})
                check_layout(page)
            page.set_viewport_size({"width": 390, "height": 844})
            verify_actions(page, engine)
            page.reload()
            expect(goal).to_be_visible()
            page.get_by_role("button", name="Обновить", exact=True).click()
            page.wait_for_function("window.fixture.reads === 2")
            goal.click()
            page.get_by_label("Ближайший шаг", exact=True).fill("Изменённый шаг")
            page.get_by_role("button", name="Сохранить в Notion").click()
            expect(page.locator("#activity")).to_contain_text("Сохранено в Notion")
            expect(page.locator("#goal-list")).to_contain_text("Изменённый шаг")
            assert page.evaluate("window.fixture.writes.at(-1).payload") == {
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
    parser.add_argument("--browser", choices=["chromium", "webkit"], default="chromium")
    args = parser.parse_args()
    run(args.channel, args.browser)
    print("Browser UI regression passed.")
