import { createRulesetStore } from "./ruleset-data.mjs";
import { evaluateLookup, matchRules, parseQuery } from "./ruleset-matcher.mjs";

const store = createRulesetStore();
const $ = (id) => document.getElementById(id);
const fmt = (n) => n.toLocaleString();

const THEME_KEY = "route-rules-theme";
const VIEWS = new Set(["lookup", "explorer", "downloads"]);

let meta = null;
let allSources = [];
let currentView = "lookup";

// Lookup state
let lookupRequest = 0;

// Explorer state
let selectedTarget = null; // { kind: "ruleset", id: string } | { kind: "source", id: string }
let catalogScope = "all";
let entries = [];
let filtered = [];
let typeCounts = [];
let activeRuleType = "";
let page = 0;
let pageSize = 100;
let browseRequest = 0;
let filterTimer = 0;

// Downloads state
let yamlMirror = "github";

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (typeof props === "string") node.className = props;
  else if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key === "dataset") Object.assign(node.dataset, value);
      else if (key.startsWith("aria-") || key === "role" || key === "data-rs")
        node.setAttribute(key, String(value));
      else node[key] = value;
    }
  }
  for (const child of children) {
    if (child !== undefined && child !== null && child !== false) node.append(child);
  }
  return node;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function ruleFamily(type) {
  if (type.startsWith("DOMAIN")) return "domain";
  if (type.startsWith("IP-CIDR")) return "ip";
  return "classical";
}

function setStatus(id, text, error = false) {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle("error", error);
}

async function copyText(text, button, label = "Copy") {
  try {
    await navigator.clipboard.writeText(text);
    const original = button.textContent;
    button.textContent = "Copied";
    button.disabled = true;
    window.setTimeout(() => {
      button.textContent = original || label;
      button.disabled = false;
    }, 1200);
  } catch {
    button.textContent = "Failed";
    window.setTimeout(() => {
      button.textContent = label;
    }, 1200);
  }
}

function makeCopyButton(text, label = "Copy") {
  const btn = el("button", { type: "button", className: "btn btn-ghost btn-sm" }, label);
  btn.addEventListener("click", () => copyText(text, btn, label));
  return btn;
}

function highlightCode(text, needle) {
  const code = el("code");
  if (!needle) {
    code.textContent = text;
    return code;
  }
  const lower = text.toLowerCase();
  let start = 0;
  let index = lower.indexOf(needle, start);
  while (index !== -1) {
    if (index > start) code.append(text.slice(start, index));
    code.append(el("mark", null, text.slice(index, index + needle.length)));
    start = index + needle.length;
    index = lower.indexOf(needle, start);
  }
  if (start < text.length) code.append(text.slice(start));
  return code;
}

function tryParseQuery(value) {
  try {
    return parseQuery(value);
  } catch {
    return null;
  }
}

function makeShareUrl(params) {
  const url = new URL(window.location.href);
  url.hash = "";
  url.search = "";
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  return url;
}

function syncUrl({ push = false } = {}) {
  const params = {};
  if (currentView !== "lookup") params.view = currentView;
  if (currentView === "lookup") {
    const q = $("match-query").value.trim();
    if (q) params.q = q;
  } else if (currentView === "explorer" && selectedTarget) {
    params.target = `${selectedTarget.kind}:${selectedTarget.id}`;
    const filter = $("entry-filter").value.trim();
    if (filter) params.filter = filter;
    if (activeRuleType) params.type = activeRuleType;
  }
  const nextUrl = makeShareUrl(params);
  if (nextUrl.href === window.location.href) return;
  if (push) window.history.pushState(null, "", nextUrl);
  else window.history.replaceState(null, "", nextUrl);
}

/* ---------- Theme ---------- */

function readTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

function applyTheme(mode) {
  if (mode === "light" || mode === "dark") {
    document.documentElement.dataset.theme = mode;
    try {
      localStorage.setItem(THEME_KEY, mode);
    } catch {}
  } else {
    delete document.documentElement.dataset.theme;
    try {
      localStorage.removeItem(THEME_KEY);
    } catch {}
  }
  const icons = { system: "◐", light: "☀", dark: "☾" };
  const labels = { system: "Theme: System", light: "Theme: Light", dark: "Theme: Dark" };
  $("theme-icon").textContent = icons[mode];
  $("theme-toggle").title = labels[mode];
  $("theme-toggle").setAttribute("aria-label", `${labels[mode]} (click to switch)`);
}

/* ---------- View Switching ---------- */

function setView(view, { push = true } = {}) {
  if (!VIEWS.has(view)) view = "lookup";
  currentView = view;
  for (const name of VIEWS) {
    const active = name === view;
    $(`tab-${name}`).setAttribute("aria-selected", String(active));
    $(`panel-${name}`).hidden = !active;
  }
  if (view === "explorer" && meta && !selectedTarget) {
    void openTarget({ kind: "ruleset", id: meta.priority[0] }, { push: false });
  }
  syncUrl({ push });
}

/* ---------- Pipeline Strip ---------- */

function updatePipelineStrip(trace = null) {
  const steps = $("pipeline-steps").querySelectorAll(".pipeline-step");
  const byName = trace ? new Map(trace.published.map((item) => [item.name, item])) : null;
  for (const step of steps) {
    const name = step.dataset.ruleset;
    const stateNode = step.querySelector(".pipeline-state");
    if (!byName) {
      delete step.dataset.state;
      stateNode.textContent = "";
      continue;
    }
    const item = byName.get(name);
    if (!item || item.status === "none") {
      step.dataset.state = "none";
      stateNode.textContent = "";
    } else if (item.status === "winner") {
      step.dataset.state = "winner";
      stateNode.textContent = `winner · ${fmt(item.matches.length)}`;
    } else if (item.status === "matched") {
      step.dataset.state = "matched";
      stateNode.textContent = `${fmt(item.matches.length)} rule${item.matches.length === 1 ? "" : "s"}`;
    } else if (item.status === "excluded") {
      step.dataset.state = "excluded";
      stateNode.textContent = `${fmt(item.upstreamMatchCount)} upstream excl.`;
    }
  }
}

/* ---------- Lookup View ---------- */

function makeJumpToExplorerButton(target, label, filter = "") {
  const btn = el("button", { type: "button", className: "btn btn-secondary btn-sm" }, label);
  btn.addEventListener("click", () => {
    setView("explorer", { push: true });
    void openTarget(target, { filter, push: false });
  });
  return btn;
}

function renderMatchEntriesList(entriesList, target, { showArtifact = false } = {}) {
  return el(
    "ul",
    "match-list",
    ...entriesList.map((entry) => {
      const displayText = entry.raw || entry.value;
      const findBtn = el(
        "button",
        {
          type: "button",
          className: "btn btn-ghost btn-sm",
          title: "Open in Explorer filtered to this rule",
        },
        "Inspect",
      );
      findBtn.addEventListener("click", () => {
        setView("explorer", { push: true });
        void openTarget(target, { filter: displayText, push: false });
      });
      return el(
        "li",
        "match-row",
        el(
          "div",
          "match-row-main",
          el(
            "span",
            { className: "type-badge", dataset: { family: ruleFamily(entry.type) } },
            entry.type,
          ),
          el("code", "match-rule-code", displayText),
          showArtifact && entry.artifact ? el("span", "tag", entry.artifact.path) : null,
        ),
        el("div", "match-row-actions", makeCopyButton(displayText), findBtn),
      );
    }),
  );
}

function sourceExternalLink(source) {
  if (source.fetches?.length) {
    return el(
      "a",
      {
        className: "btn btn-ghost btn-sm",
        href: source.fetches[0].url,
        target: "_blank",
        rel: "noopener noreferrer",
      },
      "Upstream ↗",
    );
  }
  if (source.path && meta?.repository) {
    return el(
      "a",
      {
        className: "btn btn-ghost btn-sm",
        href: `https://github.com/${meta.repository}/blob/main/config/${source.path}`,
        target: "_blank",
        rel: "noopener noreferrer",
      },
      "Repo file ↗",
    );
  }
  return null;
}

function statusTagClass(status) {
  if (status === "winner") return "tag tag-winner";
  if (status === "matched") return "tag tag-matched";
  if (status === "excluded") return "tag tag-excluded";
  return "tag tag-inactive";
}

function renderLookupResults(
  query,
  trace,
  { upstreamState = "done", upstreamError = null, onRetryUpstream = null } = {},
) {
  updatePipelineStrip(trace);
  const nodes = [];
  const kindLabel = query.kind === "ip" ? `IPv${query.family}` : "Domain";
  const shareUrl = makeShareUrl({ q: query.value }).href;

  // 1. Verdict Card
  const verdictTop = el(
    "div",
    "verdict-top",
    el(
      "div",
      "verdict-route",
      el("span", "verdict-query", query.value),
      el("span", "tag", kindLabel),
      el("span", "verdict-arrow", "→"),
      el("span", { className: "rs-badge", "data-rs": trace.effective }, trace.effective),
      trace.isFallback
        ? el("span", "tag", "Fallback")
        : el(
            "span",
            "tag tag-winner",
            trace.hasUncertainEarlier ? "First confirmed match" : "Effective match",
          ),
    ),
    el(
      "div",
      "result-card-actions",
      makeCopyButton(shareUrl, "Copy link"),
      makeJumpToExplorerButton(
        { kind: "ruleset", id: trace.effective },
        `Browse ${trace.effective}`,
      ),
    ),
  );

  const summaryParts = [];
  if (trace.isFallback) {
    summaryParts.push(
      `No published ruleset matched. Unmatched traffic falls back to ${meta.fallback}.`,
    );
  } else {
    const rank = meta.priority.indexOf(trace.winner) + 1;
    const others = trace.matchedPublished.filter((item) => !item.isWinner).map((item) => item.name);
    summaryParts.push(
      `Matched #${rank} in priority (${trace.winner})${others.length ? `; also matched ${others.join(", ")}` : ""}.`,
    );
  }
  if (upstreamState === "loading") {
    summaryParts.push(`Checking ${fmt(allSources.length)} upstream sources…`);
  } else if (upstreamState === "done") {
    const excludedCount = (trace.upstreamGroups ?? [])
      .flatMap((g) => g.sources)
      .filter((s) => s.status === "excluded").length;
    summaryParts.push(
      `Matched ${fmt(trace.totalUpstreamMatches)} upstream ruleset${trace.totalUpstreamMatches === 1 ? "" : "s"}${excludedCount ? ` (${fmt(excludedCount)} excluded from published output)` : ""}.`,
    );
  }

  const verdictCard = el(
    "article",
    { className: "verdict-card", "data-rs": trace.effective },
    verdictTop,
    el("p", "verdict-summary", summaryParts.join(" ")),
  );
  if (trace.hasUncertainEarlier) {
    verdictCard.append(
      el(
        "p",
        "small muted",
        "Note: contextual classical rules (port, process, source IP, ASN, or Go-only regex) exist at or ahead of this match and cannot be evaluated from a bare domain or IP.",
      ),
    );
  }
  nodes.push(verdictCard);

  // 2. Published Rulesets Section
  const publishedSection = el(
    "section",
    "result-section",
    el(
      "div",
      "result-section-head",
      el(
        "h2",
        null,
        "Matched Published Rulesets",
        el("span", "tag", `${fmt(trace.matchedPublished.length)} / ${fmt(meta.priority.length)}`),
      ),
    ),
  );
  if (trace.matchedPublished.length) {
    for (const item of trace.matchedPublished) {
      const target = { kind: "ruleset", id: item.name };
      publishedSection.append(
        el(
          "article",
          { className: "result-card", "data-rs": item.name },
          el(
            "div",
            "result-card-head",
            el(
              "div",
              "result-card-title",
              el("span", { className: "rs-badge", "data-rs": item.name }, item.name),
              el("span", "tag", `Priority #${item.rank + 1}`),
              item.isWinner
                ? el("span", "tag tag-winner", "Winner")
                : el("span", "tag tag-matched", `Lower priority than ${trace.winner}`),
              el(
                "span",
                "small muted",
                `${fmt(item.matches.length)} matching ${item.matches.length === 1 ? "rule" : "rules"}`,
              ),
            ),
            el(
              "div",
              "result-card-actions",
              makeJumpToExplorerButton(target, `Browse ${item.name} →`),
            ),
          ),
          renderMatchEntriesList(item.matches, target, { showArtifact: true }),
        ),
      );
    }
  } else {
    publishedSection.append(
      el(
        "p",
        "empty-state",
        trace.uncheckedPublished.length
          ? `No published ${kindLabel.toLowerCase()} rule matched. Check the unevaluated contextual rules below.`
          : `No published rule matched ${query.value}. Traffic falls back to ${meta.fallback}.`,
      ),
    );
  }
  nodes.push(publishedSection);

  // 3. Upstream Rulesets Section
  const upstreamSection = el(
    "section",
    "result-section",
    el(
      "div",
      "result-section-head",
      el(
        "h2",
        null,
        "Matched Upstream Rulesets",
        upstreamState === "loading"
          ? el("span", "tag", "Loading upstreams…")
          : upstreamState === "error"
            ? el("span", "tag tag-excluded", "Failed to load")
            : el("span", "tag", `${fmt(trace.totalUpstreamMatches)} / ${fmt(allSources.length)}`),
      ),
    ),
  );

  if (upstreamState === "loading") {
    upstreamSection.append(
      el("p", "empty-state", `Fetching normalized upstream rulesets to match ${query.value}…`),
    );
  } else if (upstreamState === "error") {
    const retryBtn = el("button", { type: "button", className: "btn btn-sm" }, "Retry upstreams");
    if (onRetryUpstream) retryBtn.addEventListener("click", onRetryUpstream);
    upstreamSection.append(
      el(
        "div",
        "banner banner-error",
        el("span", null, `Could not check every upstream ruleset. ${upstreamError}`),
        retryBtn,
      ),
    );
  } else if (!trace.upstreamGroups?.length) {
    upstreamSection.append(
      el(
        "p",
        "empty-state",
        `No configured upstream ruleset contains a rule matching ${query.value}.`,
      ),
    );
  } else {
    for (const group of trace.upstreamGroups) {
      const groupWrap = el(
        "div",
        "upstream-group",
        el(
          "div",
          "upstream-group-label",
          el("span", { className: "rs-badge", "data-rs": group.ruleset }, group.ruleset),
          el(
            "span",
            null,
            `${fmt(group.sources.length)} matching upstream ${group.sources.length === 1 ? "source" : "sources"}`,
          ),
        ),
      );
      for (const item of group.sources) {
        const target = { kind: "source", id: item.source.id };
        groupWrap.append(
          el(
            "article",
            { className: "result-card", "data-rs": item.source.ruleset },
            el(
              "div",
              "result-card-head",
              el(
                "div",
                "result-card-title",
                el("span", "result-source-name", item.source.name),
                el("span", "tag", item.source.kind),
                el("span", statusTagClass(item.status), item.statusLabel),
              ),
              el(
                "div",
                "result-card-actions",
                sourceExternalLink(item.source),
                makeJumpToExplorerButton(target, "Browse upstream →"),
              ),
            ),
            renderMatchEntriesList(item.matches, target),
          ),
        );
      }
      upstreamSection.append(groupWrap);
    }
  }
  nodes.push(upstreamSection);

  // 4. Unevaluated Contextual Rules Disclosure
  if (trace.uncheckedPublished.length) {
    const totalUnsupported = trace.uncheckedPublished.reduce(
      (sum, item) => sum + item.unsupported.length,
      0,
    );
    const items = trace.uncheckedPublished.map((item) => {
      const types = [...new Set(item.unsupported.map((e) => e.type))].sort().join(", ");
      const browseBtn = el(
        "button",
        { type: "button", className: "btn btn-ghost btn-sm" },
        `Browse ${item.name} →`,
      );
      browseBtn.addEventListener("click", () => {
        setView("explorer", { push: true });
        void openTarget({ kind: "ruleset", id: item.name }, { push: false });
      });
      return el(
        "li",
        null,
        el("span", { className: "rs-badge", "data-rs": item.name }, item.name),
        ` ${fmt(item.unsupported.length)} unevaluated entries (${types}) `,
        browseBtn,
      );
    });
    nodes.push(
      el(
        "details",
        "disclosure-card",
        el(
          "summary",
          null,
          `Unevaluated contextual rules (${fmt(totalUnsupported)} across ${fmt(trace.uncheckedPublished.length)} ruleset${trace.uncheckedPublished.length === 1 ? "" : "s"})`,
        ),
        el(
          "div",
          "disclosure-body",
          el(
            "p",
            "muted",
            "These rules depend on runtime connection metadata (destination port, process name, source IP, ASN, logical expressions) or Go-only regex syntax. They may alter the effective route in Mihomo.",
          ),
          el("ul", "disclosure-list", ...items),
        ),
      ),
    );
  }

  $("match-results").replaceChildren(...nodes);
}

async function runUpstreamLookup(query, publishedResults, requestId) {
  try {
    const loadedUpstreams = await store.loadAllSourcesForQuery(query.kind);
    if (requestId !== lookupRequest) return;
    const upstreamResults = loadedUpstreams.map(({ source, entries: sourceEntries }) => ({
      source,
      ...matchRules(sourceEntries, query),
    }));
    const trace = evaluateLookup({ meta, publishedResults, upstreamResults });
    setStatus(
      "match-status",
      `${query.value}: matched ${fmt(trace.matchedPublished.length)} published ruleset${trace.matchedPublished.length === 1 ? "" : "s"} and ${fmt(trace.totalUpstreamMatches)} upstream source${trace.totalUpstreamMatches === 1 ? "" : "s"}.`,
    );
    renderLookupResults(query, trace, { upstreamState: "done" });
  } catch (error) {
    if (requestId !== lookupRequest) return;
    const trace = evaluateLookup({ meta, publishedResults, upstreamResults: null });
    setStatus(
      "match-status",
      `Published rulesets checked, but upstream check failed: ${error.message}`,
      true,
    );
    renderLookupResults(query, trace, {
      upstreamState: "error",
      upstreamError: error.message,
      onRetryUpstream: () => {
        renderLookupResults(query, trace, { upstreamState: "loading" });
        void runUpstreamLookup(query, publishedResults, requestId);
      },
    });
  }
}

async function executeLookup(rawInput, { push = true } = {}) {
  if (!meta) return;
  const trimmed = rawInput.trim();
  $("match-query").value = trimmed;
  $("match-clear").hidden = !trimmed;

  if (!trimmed) {
    $("match-query").removeAttribute("aria-invalid");
    setStatus("match-status", "");
    updatePipelineStrip(null);
    return;
  }

  let query;
  try {
    query = parseQuery(trimmed);
    $("match-query").removeAttribute("aria-invalid");
  } catch (error) {
    $("match-query").setAttribute("aria-invalid", "true");
    setStatus("match-status", error.message, true);
    return;
  }

  const requestId = ++lookupRequest;
  syncUrl({ push });

  $("match-submit").disabled = true;
  $("match-form").setAttribute("aria-busy", "true");
  setStatus("match-status", `Checking published rulesets for ${query.value}…`);

  try {
    const publishedResults = await Promise.all(
      meta.priority.map(async (name) => ({
        name,
        ...matchRules(await store.loadRulesForQuery(name, query.kind), query),
      })),
    );
    if (requestId !== lookupRequest) return;
    const partialTrace = evaluateLookup({ meta, publishedResults, upstreamResults: null });
    setStatus(
      "match-status",
      `Published check complete for ${query.value}. Checking ${fmt(allSources.length)} upstream sources…`,
    );
    renderLookupResults(query, partialTrace, { upstreamState: "loading" });
    await runUpstreamLookup(query, publishedResults, requestId);
  } catch (error) {
    if (requestId !== lookupRequest) return;
    updatePipelineStrip(null);
    setStatus(
      "match-status",
      `Could not check published rulesets. ${error.message} Please try again.`,
      true,
    );
  } finally {
    if (requestId === lookupRequest) {
      $("match-submit").disabled = false;
      $("match-form").removeAttribute("aria-busy");
    }
  }
}

/* ---------- Explorer View ---------- */

function sourceRuleTotal(source) {
  return (source.artifacts ?? []).reduce((sum, a) => sum + a.rule_count, 0);
}

function rulesetCounts(name) {
  const rs = (meta?.rulesets ?? []).find((item) => item.name === name);
  const f = rs?.final ?? { domain: 0, classical: 0, ipcidr: 0 };
  return {
    domain: f.domain ?? 0,
    classical: f.classical ?? 0,
    ipcidr: f.ipcidr ?? 0,
    total: (f.domain ?? 0) + (f.classical ?? 0) + (f.ipcidr ?? 0),
  };
}

function isSelected(kind, id) {
  return selectedTarget?.kind === kind && selectedTarget?.id === id;
}

function renderCatalog() {
  if (!meta) return;
  const needle = $("catalog-filter").value.trim().toLowerCase();
  const container = $("catalog-list");
  const fragments = [];

  if (catalogScope === "all" || catalogScope === "published") {
    const matchingRulesets = meta.priority.filter(
      (name) => !needle || name.toLowerCase().includes(needle),
    );
    if (matchingRulesets.length) {
      const group = el(
        "div",
        "catalog-group",
        el("div", "catalog-section-label", `Published Rulesets (${matchingRulesets.length})`),
      );
      for (const name of matchingRulesets) {
        const c = rulesetCounts(name);
        const btn = el(
          "button",
          {
            type: "button",
            className: "catalog-item",
            "aria-current": isSelected("ruleset", name) ? "true" : "false",
          },
          el(
            "span",
            "catalog-item-main",
            el(
              "span",
              "catalog-item-title",
              el("span", { className: "rs-dot", "data-rs": name }),
              name,
            ),
            el(
              "span",
              "catalog-item-sub",
              `${fmt(c.domain)}D · ${fmt(c.ipcidr)}IP · ${fmt(c.classical)}C`,
            ),
          ),
          el("span", "catalog-item-count", fmt(c.total)),
        );
        btn.addEventListener("click", () => {
          $("catalog-sidebar").classList.remove("is-open");
          void openTarget({ kind: "ruleset", id: name }, { push: true });
        });
        group.append(btn);
      }
      fragments.push(group);
    }
  }

  if (catalogScope === "all" || catalogScope === "upstream") {
    const filteredSources = allSources.filter(
      (src) =>
        !needle ||
        src.name.toLowerCase().includes(needle) ||
        src.ruleset.toLowerCase().includes(needle) ||
        src.kind.toLowerCase().includes(needle) ||
        (src.path ?? "").toLowerCase().includes(needle) ||
        (src.lists ?? []).some((list) => list.toLowerCase().includes(needle)),
    );
    if (filteredSources.length) {
      const section = el(
        "div",
        "catalog-group",
        el("div", "catalog-section-label", `Upstream Rulesets (${filteredSources.length})`),
      );
      for (const rsName of meta.priority) {
        const groupSources = filteredSources.filter((src) => src.ruleset === rsName);
        if (!groupSources.length) continue;
        const details = el(
          "details",
          { className: "catalog-details", open: true },
          el(
            "summary",
            null,
            el(
              "span",
              { className: "catalog-item-title" },
              el("span", { className: "rs-dot", "data-rs": rsName }),
              rsName,
            ),
            el("span", "catalog-item-count", String(groupSources.length)),
          ),
        );
        const itemsWrap = el("div", "catalog-details-items");
        for (const src of groupSources) {
          const total = sourceRuleTotal(src);
          const btn = el(
            "button",
            {
              type: "button",
              className: "catalog-item",
              title: src.name,
              "aria-current": isSelected("source", src.id) ? "true" : "false",
            },
            el(
              "span",
              "catalog-item-main",
              el("span", "catalog-item-title", src.name),
              el("span", "catalog-item-sub", src.kind),
            ),
            el("span", "catalog-item-count", fmt(total)),
          );
          btn.addEventListener("click", () => {
            $("catalog-sidebar").classList.remove("is-open");
            void openTarget({ kind: "source", id: src.id }, { push: true });
          });
          itemsWrap.append(btn);
        }
        details.append(itemsWrap);
        section.append(details);
      }
      fragments.push(section);
    }
  }

  if (!fragments.length) {
    fragments.push(el("p", "empty-state", "No rulesets or upstream sources match."));
  }
  container.replaceChildren(...fragments);
}

function renderRulesetHeader(name, textArtifacts) {
  const rs = (meta.rulesets ?? []).find((item) => item.name === name);
  const rank = meta.priority.indexOf(name) + 1;
  const allArtifacts = meta.artifacts.filter((a) => a.ruleset === name);
  const counts = rulesetCounts(name);
  const beforeTotal =
    (rs?.before_optimization?.domain ?? 0) +
    (rs?.before_optimization?.ipcidr ?? 0) +
    (rs?.before_optimization?.classical ?? 0);
  const removed = Math.max(0, beforeTotal - counts.total);

  const header = $("inspector-header");
  const badges = el(
    "div",
    "inspector-badges",
    el("span", "tag", "Published Ruleset"),
    el("span", { className: "rs-badge", "data-rs": name }, name),
    rank > 0 ? el("span", "tag", `Priority #${rank}`) : null,
    ...(rs?.excluded?.length
      ? [el("span", "tag tag-excluded", `Excludes: ${rs.excluded.join(", ")}`)]
      : []),
  );

  const stats = el(
    "div",
    "stat-pills",
    el("span", "stat-pill", "Total ", el("strong", null, fmt(counts.total))),
    el("span", "stat-pill", "Domain ", el("strong", null, fmt(counts.domain))),
    el("span", "stat-pill", "IP-CIDR ", el("strong", null, fmt(counts.ipcidr))),
    el("span", "stat-pill", "Classical ", el("strong", null, fmt(counts.classical))),
    removed > 0
      ? el("span", "stat-pill", "Deduplicated / Excluded ", el("strong", null, fmt(removed)))
      : null,
  );

  const downloads = el(
    "div",
    "provenance-row",
    el("span", "muted", "Files:"),
    el(
      "div",
      "chip-list",
      ...textArtifacts.map((a) =>
        el(
          "a",
          {
            className: "mini-link-chip",
            href: store.artifactUrl(a),
            target: "_blank",
            rel: "noopener noreferrer",
          },
          `${a.path} (${formatBytes(a.bytes)})`,
        ),
      ),
      ...allArtifacts
        .filter((a) => a.format === "mrs")
        .map((a) =>
          el(
            "a",
            {
              className: "mini-link-chip",
              href: a.github_url || store.artifactUrl(a),
              target: "_blank",
              rel: "noopener noreferrer",
            },
            `${a.path} (${formatBytes(a.bytes)})`,
          ),
        ),
    ),
  );

  const rsSources = allSources.filter((src) => src.ruleset === name);
  const sourcesRow = rsSources.length
    ? el(
        "div",
        "provenance-row",
        el("span", "muted", `Upstream sources (${rsSources.length}):`),
        el(
          "div",
          "chip-list",
          ...rsSources.map((src) => {
            const chip = el("button", { type: "button", className: "mini-link-chip" }, src.name);
            chip.addEventListener(
              "click",
              () => void openTarget({ kind: "source", id: src.id }, { push: true }),
            );
            return chip;
          }),
        ),
      )
    : null;

  header.replaceChildren(
    badges,
    el("h2", "inspector-title", name),
    stats,
    downloads,
    ...(sourcesRow ? [sourcesRow] : []),
  );
  $("mobile-target-label").textContent = `Published: ${name}`;
}

function renderSourceHeader(source) {
  const header = $("inspector-header");
  const targetRulesetBtn = el(
    "button",
    {
      type: "button",
      className: "rs-badge",
      "data-rs": source.ruleset,
      title: `Open published ${source.ruleset}`,
    },
    `→ ${source.ruleset}`,
  );
  targetRulesetBtn.addEventListener(
    "click",
    () => void openTarget({ kind: "ruleset", id: source.ruleset }, { push: true }),
  );

  const badges = el(
    "div",
    "inspector-badges",
    el("span", "tag", "Upstream Ruleset"),
    targetRulesetBtn,
    el("span", "tag", source.kind),
    source.all_lists ? el("span", "tag", "all_lists") : null,
    ...(source.require_attributes ?? []).map((attr) => el("span", "tag", `@${attr}`)),
  );

  const accepted = source.accepted ?? { domain: 0, ipcidr: 0, classical: 0 };
  const loadedTotal = sourceRuleTotal(source);
  const acceptedTotal = (accepted.domain ?? 0) + (accepted.ipcidr ?? 0) + (accepted.classical ?? 0);
  const ignoredEntries = Object.entries(source.ignored ?? {});

  const stats = el(
    "div",
    "stat-pills",
    el("span", "stat-pill", "Input ", el("strong", null, fmt(source.input_rules ?? 0))),
    el("span", "stat-pill", "Normalized ", el("strong", null, fmt(loadedTotal))),
    el("span", "stat-pill", "Accepted ", el("strong", null, fmt(acceptedTotal))),
    source.omitted_as_covered
      ? el(
          "span",
          "stat-pill",
          "Omitted as covered ",
          el("strong", null, fmt(source.omitted_as_covered)),
        )
      : null,
    ignoredEntries.length
      ? el(
          "span",
          "stat-pill",
          "Ignored ",
          el("strong", null, ignoredEntries.map(([k, v]) => `${k}:${v}`).join(", ")),
        )
      : null,
  );

  const provenanceRows = [];

  if (source.fetches?.length) {
    provenanceRows.push(
      el(
        "div",
        "provenance-row",
        el("span", "muted", "Upstream URL:"),
        el(
          "div",
          "chip-list",
          ...source.fetches.map((f) => {
            const label = [
              f.url,
              formatBytes(f.bytes),
              f.last_modified ? `modified ${f.last_modified}` : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return el(
              "a",
              {
                className: "mini-link-chip",
                href: f.url,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              label,
            );
          }),
        ),
      ),
    );
  }

  if (source.path) {
    const repoUrl = meta.repository
      ? `https://github.com/${meta.repository}/blob/main/config/${source.path}`
      : null;
    provenanceRows.push(
      el(
        "div",
        "provenance-row",
        el("span", "muted", "Repository file:"),
        repoUrl
          ? el(
              "a",
              {
                className: "mini-link-chip",
                href: repoUrl,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              `config/${source.path} ↗`,
            )
          : el("code", null, `config/${source.path}`),
      ),
    );
  }

  if (source.lists?.length) {
    provenanceRows.push(
      el(
        "div",
        "provenance-row",
        el("span", "muted", "V2Fly lists:"),
        el(
          "div",
          "chip-list",
          ...source.lists.map((listName) =>
            el(
              "a",
              {
                className: "mini-link-chip",
                href: `https://github.com/v2fly/domain-list-community/blob/master/data/${encodeURIComponent(listName)}`,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              listName,
            ),
          ),
        ),
      ),
    );
  }

  if (source.artifacts?.length) {
    provenanceRows.push(
      el(
        "div",
        "provenance-row",
        el("span", "muted", "Snapshot files:"),
        el(
          "div",
          "chip-list",
          ...source.artifacts.map((a) =>
            el(
              "a",
              {
                className: "mini-link-chip",
                href: store.artifactUrl(a),
                target: "_blank",
                rel: "noopener noreferrer",
              },
              `${a.path} (${fmt(a.rule_count)} · ${formatBytes(a.bytes)})`,
            ),
          ),
        ),
      ),
    );
  }

  header.replaceChildren(
    badges,
    el("h2", "inspector-title", source.name),
    stats,
    ...provenanceRows,
  );
  $("mobile-target-label").textContent = `Upstream: ${source.name}`;
}

function renderTypePills() {
  const pills = [];
  const makePill = (type, label, count) => {
    const btn = el(
      "button",
      {
        type: "button",
        className: `type-pill-btn${activeRuleType === type ? " is-active" : ""}`,
      },
      label,
      el("span", "muted", fmt(count)),
    );
    btn.addEventListener("click", () => {
      activeRuleType = type;
      renderTypePills();
      applyEntryFilter({ sync: true });
    });
    return btn;
  };
  pills.push(makePill("", "All", entries.length));
  for (const [type, count] of typeCounts) {
    pills.push(makePill(type, type, count));
  }
  $("entry-type-pills").replaceChildren(...pills);
}

function renderEntryPage() {
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  if (page >= totalPages) page = totalPages - 1;
  const start = page * pageSize;
  const end = Math.min(start + pageSize, filtered.length);
  const needle = $("entry-filter").value.trim().toLowerCase();

  const rows = filtered.slice(start, end).map((entry) => {
    const displayText = entry.raw || entry.value;
    const actions = [makeCopyButton(displayText)];
    if (entry.type === "DOMAIN" || entry.type === "DOMAIN-SUFFIX") {
      const testBtn = el(
        "button",
        {
          type: "button",
          className: "btn btn-ghost btn-sm",
          title: `Inspect ${entry.value} in Lookup`,
        },
        "Test",
      );
      testBtn.addEventListener("click", () => {
        setView("lookup", { push: true });
        void executeLookup(entry.value, { push: false });
      });
      actions.push(testBtn);
    }
    return el(
      "tr",
      null,
      el(
        "td",
        "col-type",
        el(
          "span",
          { className: "type-badge", dataset: { family: ruleFamily(entry.type) } },
          entry.type,
        ),
      ),
      el("td", "col-entry", highlightCode(displayText, needle)),
      el("td", "col-actions", el("div", "row-actions", ...actions)),
    );
  });

  $("entry-rows").replaceChildren(...rows);
  $("entry-empty").hidden = filtered.length !== 0;
  $("first-page").disabled = page === 0;
  $("previous-page").disabled = page === 0;
  $("next-page").disabled = end >= filtered.length;
  $("last-page").disabled = end >= filtered.length;
  $("page-indicator").textContent = `${fmt(page + 1)} / ${fmt(totalPages)}`;

  const totalNote =
    filtered.length !== entries.length ? ` (filtered from ${fmt(entries.length)})` : "";
  $("entry-count").textContent = filtered.length
    ? `Showing ${fmt(start + 1)}–${fmt(end)} of ${fmt(filtered.length)} entries${totalNote}`
    : `0 of ${fmt(entries.length)} entries`;
}

function updateLookupShortcut() {
  const raw = $("entry-filter").value.trim();
  $("entry-filter-clear").hidden = !raw;
  const parsed = raw ? tryParseQuery(raw) : null;
  const btn = $("entry-lookup-shortcut");
  if (parsed) {
    btn.textContent = `Lookup "${parsed.value}" →`;
    btn.dataset.query = parsed.value;
    btn.hidden = false;
  } else {
    btn.hidden = true;
    delete btn.dataset.query;
  }
}

function applyEntryFilter({ sync = false } = {}) {
  const needle = $("entry-filter").value.trim().toLowerCase();
  updateLookupShortcut();
  filtered =
    !activeRuleType && !needle
      ? entries
      : entries.filter(
          (entry) =>
            (!activeRuleType || entry.type === activeRuleType) &&
            (!needle || (entry.search ?? entry.value.toLowerCase()).includes(needle)),
        );
  page = 0;
  renderEntryPage();
  if (sync) syncUrl({ push: false });
}

async function openTarget(target, { filter = "", type = "", push = true } = {}) {
  if (!meta) return;
  selectedTarget = target;
  const requestId = ++browseRequest;
  renderCatalog();

  $("browse-content").hidden = true;
  $("inspector-toolbar").hidden = true;
  $("browse-retry").hidden = true;

  const targetLabel =
    target.kind === "ruleset"
      ? target.id
      : (allSources.find((s) => s.id === target.id)?.name ?? target.id);
  setStatus("browse-status", `Loading ${targetLabel}…`);

  try {
    let loaded;
    if (target.kind === "ruleset") {
      const [rulesList, artifacts] = await Promise.all([
        store.loadRules(target.id),
        store.textArtifacts(target.id),
      ]);
      if (requestId !== browseRequest) return;
      loaded = rulesList;
      renderRulesetHeader(target.id, artifacts);
    } else {
      const [source, rulesList] = await Promise.all([
        store.getSource(target.id),
        store.loadSourceRules(target.id),
      ]);
      if (requestId !== browseRequest) return;
      loaded = rulesList;
      renderSourceHeader(source);
    }

    entries = loaded;
    const countsMap = new Map();
    for (const entry of entries) {
      countsMap.set(entry.type, (countsMap.get(entry.type) ?? 0) + 1);
    }
    typeCounts = [...countsMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    activeRuleType = type && countsMap.has(type) ? type : "";
    $("entry-filter").value = filter;
    renderTypePills();

    if (entries.length === 0) {
      setStatus("browse-status", `No normalized rules in ${targetLabel}.`);
      $("inspector-toolbar").hidden = true;
      $("browse-content").hidden = true;
    } else {
      setStatus("browse-status", "");
      $("inspector-toolbar").hidden = false;
      $("browse-content").hidden = false;
      applyEntryFilter({ sync: false });
    }
    syncUrl({ push });
  } catch (error) {
    if (requestId !== browseRequest) return;
    setStatus("browse-status", `Unable to load ${targetLabel}. ${error.message}`, true);
    $("browse-retry").hidden = false;
  }
}

/* ---------- Downloads & Stats View ---------- */

function buildMihomoYaml(mirror) {
  if (!meta) return "";
  const listed = meta.artifacts.filter((a) => a.format === "mrs" || a.behavior === "classical");
  const byRuleset = new Map(meta.priority.map((name) => [name, []]));
  for (const a of listed) {
    if (!byRuleset.has(a.ruleset)) byRuleset.set(a.ruleset, []);
    byRuleset.get(a.ruleset).push(a);
  }
  const lines = ["rule-providers:"];
  for (const name of byRuleset.keys()) {
    const items = byRuleset.get(name);
    for (const a of items) {
      const providerKey = `${a.ruleset}-${a.behavior}`;
      const url = mirror === "jsdelivr" ? a.jsdelivr_url : a.github_url;
      lines.push(`  ${providerKey}:`);
      lines.push("    type: http");
      lines.push(`    behavior: ${a.behavior}`);
      lines.push(`    format: ${a.format}`);
      lines.push(`    url: ${url}`);
      lines.push(`    path: ./ruleset/${a.path}`);
      lines.push("    interval: 86400");
    }
  }
  return lines.join("\n");
}

function renderDownloadsTable() {
  if (!meta) return;
  const showLists = $("show-text-lists").checked;
  const items = meta.artifacts.filter(
    (a) => showLists || a.format === "mrs" || a.behavior === "classical",
  );
  const rows = items.map((a) => {
    const browseBtn =
      a.format === "text"
        ? el("button", { type: "button", className: "btn btn-ghost btn-sm" }, "Browse")
        : null;
    if (browseBtn) {
      browseBtn.addEventListener("click", () => {
        setView("explorer", { push: true });
        void openTarget({ kind: "ruleset", id: a.ruleset }, { push: false });
      });
    }
    return el(
      "tr",
      null,
      el("td", null, el("code", null, a.path)),
      el("td", null, el("span", { className: "rs-badge", "data-rs": a.ruleset }, a.ruleset)),
      el("td", null, el("span", "tag", a.behavior), " ", el("span", "tag", a.format)),
      el("td", "num", fmt(a.rule_count)),
      el("td", "num", formatBytes(a.bytes)),
      el(
        "td",
        "links-cell",
        el("a", { href: a.github_url, target: "_blank", rel: "noopener noreferrer" }, "GitHub"),
        " ",
        makeCopyButton(a.github_url, "Copy"),
        el("span", "sep", "·"),
        el("a", { href: a.jsdelivr_url, target: "_blank", rel: "noopener noreferrer" }, "jsDelivr"),
        " ",
        makeCopyButton(a.jsdelivr_url, "Copy"),
        browseBtn ? el("span", "sep", "·") : null,
        browseBtn,
      ),
    );
  });
  $("downloads-tbody").replaceChildren(...rows);
}

function renderDownloadsEnhancements() {
  $("yaml-snippet-card").hidden = false;
  $("show-text-lists-wrap").hidden = false;
  $("yaml-snippet").textContent = buildMihomoYaml(yamlMirror);
  renderDownloadsTable();
}

/* ---------- URL Hydration & Initialization ---------- */

function renderLookupPlaceholder() {
  $("match-results").replaceChildren(
    el(
      "div",
      { className: "empty-hero", id: "lookup-placeholder" },
      el(
        "div",
        "empty-grid",
        el(
          "div",
          "info-tile",
          el("h3", null, "Published Routing Trace"),
          el(
            "p",
            "muted",
            "Evaluates all published domain, IP-CIDR, and classical rule files in priority order and highlights the effective route or fallback.",
          ),
        ),
        el(
          "div",
          "info-tile",
          el("h3", null, "Upstream Source Provenance"),
          el(
            "p",
            "muted",
            "Checks every configured upstream ruleset—including rules later excluded by higher-priority sets—so you can see exactly where each match came from.",
          ),
        ),
        el(
          "div",
          "info-tile",
          el("h3", null, "Direct Rule Inspection"),
          el(
            "p",
            "muted",
            "Jump directly from any matched ruleset or upstream source into the Explorer to search, filter, and copy its full contents.",
          ),
        ),
      ),
    ),
  );
}

function resetLookupView() {
  lookupRequest += 1;
  $("match-query").value = "";
  $("match-clear").hidden = true;
  $("match-query").removeAttribute("aria-invalid");
  $("match-submit").disabled = false;
  $("match-form").removeAttribute("aria-busy");
  setStatus("match-status", "");
  updatePipelineStrip(null);
  renderLookupPlaceholder();
}

async function applyLocationState() {
  if (!meta) return;
  const params = new URLSearchParams(window.location.search);
  const hash = window.location.hash;
  let view = params.get("view");
  if (!view && hash === "#browse") view = "explorer";
  if (!VIEWS.has(view)) view = "lookup";

  setView(view, { push: false });

  if (view === "lookup") {
    const q = params.get("q");
    if (q) {
      await executeLookup(q, { push: false });
    } else {
      resetLookupView();
    }
  } else if (view === "explorer") {
    const rawTarget = params.get("target") ?? "";
    const filter = params.get("filter") ?? "";
    const type = params.get("type") ?? "";
    let target = { kind: "ruleset", id: meta.priority[0] };
    if (rawTarget.startsWith("ruleset:")) {
      const id = rawTarget.slice("ruleset:".length);
      if (meta.priority.includes(id)) target = { kind: "ruleset", id };
    } else if (rawTarget.startsWith("source:")) {
      const id = rawTarget.slice("source:".length);
      if (allSources.some((s) => s.id === id)) target = { kind: "source", id };
    }
    await openTarget(target, { filter, type, push: false });
  }
}

async function initialize() {
  $("app-status-bar").hidden = true;
  try {
    meta = await store.loadMeta();
    allSources = await store.listSources();
    $("match-query").disabled = false;
    $("match-submit").disabled = false;
    renderCatalog();
    renderDownloadsEnhancements();
    await applyLocationState();
  } catch (error) {
    $("app-status-text").textContent = `Unable to load ruleset metadata. ${error.message}`;
    $("app-status-bar").hidden = false;
  }
}

/* ---------- Event Listeners ---------- */

applyTheme(readTheme());
$("theme-toggle").addEventListener("click", () => {
  const order = ["system", "light", "dark"];
  const current = readTheme();
  const next = order[(order.indexOf(current) + 1) % order.length];
  applyTheme(next);
});

$("brand-home").addEventListener("click", (e) => {
  e.preventDefault();
  setView("lookup", { push: true });
});

for (const btn of document.querySelectorAll(".tab-btn")) {
  btn.addEventListener("click", () => setView(btn.dataset.view, { push: true }));
}

$("load-retry").addEventListener("click", () => void initialize());

// Lookup events
$("match-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void executeLookup($("match-query").value, { push: true });
});

$("match-query").addEventListener("input", () => {
  $("match-clear").hidden = !$("match-query").value;
});

$("match-clear").addEventListener("click", () => {
  resetLookupView();
  $("match-query").focus();
  syncUrl({ push: false });
});

for (const btn of document.querySelectorAll("[data-example]")) {
  btn.addEventListener("click", () => {
    setView("lookup", { push: false });
    void executeLookup(btn.dataset.example, { push: true });
  });
}

// Explorer events
$("catalog-filter").addEventListener("input", renderCatalog);

for (const btn of document.querySelectorAll("[data-catalog-scope]")) {
  btn.addEventListener("click", () => {
    catalogScope = btn.dataset.catalogScope;
    for (const item of document.querySelectorAll("[data-catalog-scope]")) {
      item.classList.toggle("is-active", item.dataset.catalogScope === catalogScope);
    }
    renderCatalog();
  });
}

$("catalog-toggle").addEventListener("click", () => {
  $("catalog-sidebar").classList.toggle("is-open");
});

$("catalog-close").addEventListener("click", () => {
  $("catalog-sidebar").classList.remove("is-open");
});

$("entry-filter").addEventListener("input", () => {
  window.clearTimeout(filterTimer);
  filterTimer = window.setTimeout(() => applyEntryFilter({ sync: true }), 60);
});

$("entry-filter-clear").addEventListener("click", () => {
  $("entry-filter").value = "";
  $("entry-filter").focus();
  applyEntryFilter({ sync: true });
});

$("entry-lookup-shortcut").addEventListener("click", () => {
  const q = $("entry-lookup-shortcut").dataset.query;
  if (!q) return;
  setView("lookup", { push: true });
  void executeLookup(q, { push: false });
});

$("page-size-select").addEventListener("change", (e) => {
  pageSize = Number(e.target.value) || 100;
  page = 0;
  renderEntryPage();
});

$("first-page").addEventListener("click", () => {
  page = 0;
  renderEntryPage();
});
$("previous-page").addEventListener("click", () => {
  page = Math.max(0, page - 1);
  renderEntryPage();
});
$("next-page").addEventListener("click", () => {
  page += 1;
  renderEntryPage();
});
$("last-page").addEventListener("click", () => {
  page = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  renderEntryPage();
});

$("browse-retry").addEventListener("click", () => {
  if (selectedTarget) void openTarget(selectedTarget, { push: false });
});

// Downloads events
for (const btn of document.querySelectorAll("[data-yaml-mirror]")) {
  btn.addEventListener("click", () => {
    yamlMirror = btn.dataset.yamlMirror;
    for (const item of document.querySelectorAll("[data-yaml-mirror]")) {
      item.classList.toggle("is-active", item.dataset.yamlMirror === yamlMirror);
    }
    $("yaml-snippet").textContent = buildMihomoYaml(yamlMirror);
  });
}

$("copy-yaml").addEventListener("click", () => {
  void copyText($("yaml-snippet").textContent, $("copy-yaml"), "Copy YAML");
});

$("show-text-lists").addEventListener("change", renderDownloadsTable);

// Global delegated navigation for SSR links (pipeline pills, stats table, sources table)
document.addEventListener("click", (e) => {
  if (!meta) return;
  const rsTrigger = e.target.closest("[data-open-ruleset]");
  if (rsTrigger) {
    e.preventDefault();
    setView("explorer", { push: true });
    void openTarget({ kind: "ruleset", id: rsTrigger.dataset.openRuleset }, { push: false });
    return;
  }
  const srcTrigger = e.target.closest("[data-open-source]");
  if (srcTrigger) {
    e.preventDefault();
    setView("explorer", { push: true });
    void openTarget({ kind: "source", id: srcTrigger.dataset.openSource }, { push: false });
  }
});

// Keyboard shortcut: `/` focuses lookup search (or explorer filter when in Explorer)
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  e.preventDefault();
  if (currentView === "explorer" && !$("inspector-toolbar").hidden) {
    $("entry-filter").focus();
  } else {
    setView("lookup", { push: false });
    $("match-query").focus();
  }
});

window.addEventListener("popstate", () => {
  void applyLocationState();
});

void initialize();
