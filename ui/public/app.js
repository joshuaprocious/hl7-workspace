const title = document.querySelector("#title");
const notice = document.querySelector("#notice");
const content = document.querySelector("#content");
const tabs = { overview: "Overview", spaces: "Spaces", pages: "Pages", issues: "Issues", admin: "Admin" };
let drawId = 0;

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed.");
  return data;
}

function section(heading, rows, empty) {
  const card = element("section", "", "card");
  card.append(element("h2", heading));
  if (!rows.length) card.append(element("p", empty));
  for (const [label, detail, body] of rows) {
    const row = element(body ? "details" : "div", "", "row");
    row.append(element(body ? "summary" : "strong", label), element("div", detail, "meta"));
    if (body) row.append(element("p", body));
    card.append(row);
  }
  return card;
}

function tooling() {
  const card = section("Tooling", [], "Check connector configuration or seed synthetic workspace data.");
  const form = document.createElement("form");
  const label = element("label", "Tooling token");
  label.htmlFor = "tooling-token";
  const input = document.createElement("input");
  input.id = "tooling-token";
  input.type = "password";
  input.autocomplete = "off";
  input.required = true;
  const status = element("p");
  status.setAttribute("role", "status");
  const check = element("button", "Check connectors");
  check.type = "submit";
  const seed = element("button", "Seed demo workspace");
  seed.type = "submit";
  form.append(label, input, document.createTextNode(" "), check, document.createTextNode(" "), seed);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const seeding = event.submitter === seed;
    check.disabled = seed.disabled = true;
    status.textContent = seeding ? "Seeding…" : "Checking…";
    try {
      const result = await api(seeding ? "/api/admin/tooling/seed" : "/api/admin/tooling", {
        method: seeding ? "POST" : "GET",
        headers: { Authorization: "Bearer " + input.value },
      });
      status.textContent = seeding
        ? `Added ${result.spaces} spaces, ${result.pages} pages, and ${result.issues} issues.`
        : `Confluence: ${result.confluenceConfigured ? "configured" : "not configured"}. Jira: ${result.jiraConfigured ? "configured" : "not configured"}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      check.disabled = seed.disabled = false;
    }
  });
  card.append(form, status);
  return card;
}

async function render() {
  const id = ++drawId;
  const hash = location.hash.slice(1);
  const tab = Object.hasOwn(tabs, hash) ? hash : "overview";
  title.textContent = tabs[tab];
  content.replaceChildren();
  notice.textContent = "";
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === "#" + tab) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (tab === "admin") {
    content.append(tooling());
    return;
  }
  notice.textContent = "Loading workspace…";
  try {
    const data = await api("/api/workspace");
    if (id !== drawId) return;
    notice.textContent = "";
    const sections = {
      spaces: section("Spaces", data.spaces.map((space) => [space.name, space.category]), "No spaces yet."),
      pages: section("Pages", data.pages.map((page) => [page.title, page.space_key, page.body]), "No pages yet."),
      issues: section("Issues", data.issues.map((issue) => [issue.title, `${issue.key} · ${issue.status}`]), "No issues yet."),
    };
    content.append(...(tab === "overview" ? Object.values(sections) : [sections[tab]]));
  } catch (error) {
    if (id === drawId) notice.textContent = error.message;
  }
}

window.addEventListener("hashchange", render);
void render();
