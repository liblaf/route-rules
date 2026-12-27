import assert from "node:assert/strict";
import test from "node:test";

import { createRulesetStore } from "./ruleset-data.mjs";

const metadata = {
  priority: ["global"],
  fallback: "direct",
  rulesets: [{ name: "global" }],
  artifacts: [
    {
      path: "global.domain.list",
      ruleset: "global",
      behavior: "domain",
      format: "text",
      rule_count: 2,
    },
    {
      path: "global.domain.mrs",
      ruleset: "global",
      behavior: "domain",
      format: "mrs",
      rule_count: 2,
    },
    {
      path: "global.ipcidr.list",
      ruleset: "global",
      behavior: "ipcidr",
      format: "text",
      rule_count: 1,
    },
    {
      path: "global.ipcidr.mrs",
      ruleset: "global",
      behavior: "ipcidr",
      format: "mrs",
      rule_count: 1,
    },
    {
      path: "global.classical.txt",
      ruleset: "global",
      behavior: "classical",
      format: "text",
      rule_count: 1,
    },
  ],
};

function response(body, status = 200) {
  return new Response(body, {
    status,
    statusText: status === 200 ? "OK" : "Not Found",
  });
}

test("loads and caches text artifacts while skipping MRS files", async () => {
  const requests = [];
  const store = createRulesetStore({
    baseUrl: "https://rules.example/mihomo/",
    fetcher: async (url) => {
      requests.push(url);
      if (url.endsWith("stats.json")) return response(JSON.stringify(metadata));
      if (url.endsWith("global.domain.list")) return response("example.com\n+.example.org\n");
      if (url.endsWith("global.ipcidr.list")) return response("192.0.2.0/24\n");
      if (url.endsWith("global.classical.txt")) return response("DST-PORT,7844\n");
      throw new Error(`unexpected request ${url}`);
    },
  });

  const [first, second] = await Promise.all([store.loadRules("global"), store.loadRules("global")]);
  assert.equal(first, second);
  assert.deepEqual(
    first.map((entry) => entry.type),
    ["DOMAIN", "DOMAIN-SUFFIX", "IP-CIDR", "DST-PORT"],
  );
  assert.ok(first.every((entry) => entry.artifact.ruleset === "global"));
  assert.deepEqual(requests.sort(), [
    "https://rules.example/mihomo/global.classical.txt",
    "https://rules.example/mihomo/global.domain.list",
    "https://rules.example/mihomo/global.ipcidr.list",
    "https://rules.example/mihomo/stats.json",
  ]);
  assert.equal(
    store.artifactUrl(metadata.artifacts[0]),
    "https://rules.example/mihomo/global.domain.list",
  );
});

test("failed requests are evicted so a later request retries", async () => {
  let attempts = 0;
  const store = createRulesetStore({
    baseUrl: "https://rules.example/mihomo/",
    fetcher: async (url) => {
      if (!url.endsWith("stats.json")) return response("example.com\n");
      attempts += 1;
      return attempts === 1
        ? response("unavailable", 503)
        : response(
            JSON.stringify({
              ...metadata,
              artifacts: [
                {
                  path: "global.domain.list",
                  ruleset: "global",
                  behavior: "domain",
                  format: "text",
                  rule_count: 1,
                },
              ],
            }),
          );
    },
  });
  await assert.rejects(store.loadRules("global"), /HTTP 503/);
  assert.equal((await store.loadRules("global")).length, 1);
  assert.equal(attempts, 2);
});

test("rejects incomplete binary coverage and inaccurate artifact counts", async () => {
  const incomplete = createRulesetStore({
    baseUrl: "https://rules.example/mihomo/",
    fetcher: async () =>
      response(
        JSON.stringify({
          ...metadata,
          artifacts: [
            {
              path: "global.domain.mrs",
              ruleset: "global",
              behavior: "domain",
              format: "mrs",
              rule_count: 1,
            },
          ],
        }),
      ),
  });
  await assert.rejects(incomplete.loadRules("global"), /no text artifact for domain/);

  const mismatched = createRulesetStore({
    baseUrl: "https://rules.example/mihomo/",
    fetcher: async (url) =>
      url.endsWith("stats.json")
        ? response(
            JSON.stringify({
              ...metadata,
              artifacts: [
                {
                  path: "global.domain.list",
                  ruleset: "global",
                  behavior: "domain",
                  format: "text",
                  rule_count: 2,
                },
              ],
            }),
          )
        : response("example.com\n"),
  });
  await assert.rejects(mismatched.loadRules("global"), /expected 2 rules.*found 1/);
});

test("malformed metadata is rejected and can be retried", async () => {
  let attempts = 0;
  const store = createRulesetStore({
    baseUrl: "https://rules.example/mihomo/",
    fetcher: async () => response(JSON.stringify(++attempts === 1 ? { artifacts: [] } : metadata)),
  });
  await assert.rejects(store.loadMeta(), /ruleset priority and fallback/);
  assert.deepEqual(await store.loadMeta(), metadata);
});

test("query loading skips unrelated fetches and textArtifacts ignores unknown behaviors", async () => {
  const requests = [];
  const store = createRulesetStore({
    baseUrl: "https://rules.example/mihomo/",
    fetcher: async (url) => {
      requests.push(url);
      if (url.endsWith("stats.json"))
        return response(
          JSON.stringify({
            ...metadata,
            artifacts: [
              ...metadata.artifacts,
              {
                path: "global.custom.txt",
                ruleset: "global",
                behavior: "custom",
                format: "text",
                rule_count: 1,
              },
            ],
          }),
        );
      if (url.endsWith("global.domain.list")) return response("example.com\n+.example.org\n");
      if (url.endsWith("global.ipcidr.list")) return response("192.0.2.0/24\n");
      if (url.endsWith("global.classical.txt")) return response("DST-PORT,7844\n");
      throw new Error(`unexpected request ${url}`);
    },
  });

  const artifacts = await store.textArtifacts("global");
  assert.deepEqual(
    artifacts.map((artifact) => artifact.path),
    ["global.domain.list", "global.ipcidr.list", "global.classical.txt"],
  );
  const ipEntries = await store.loadRulesForQuery("global", "ip");
  assert.deepEqual(
    ipEntries.map((entry) => entry.type),
    ["IP-CIDR", "DST-PORT"],
  );
  assert.ok(!requests.some((url) => url.endsWith("global.domain.list")));
  const domainEntries = await store.loadRulesForQuery("global", "domain");
  assert.deepEqual(
    domainEntries.map((entry) => entry.type),
    ["DOMAIN", "DOMAIN-SUFFIX", "DST-PORT"],
  );
  const allEntries = await store.loadRules("global");
  assert.equal(allEntries.length, 4);
  assert.equal(requests.length, 4);
});

test("upstream source APIs list, cache, filter by query kind, and handle empty sources", async () => {
  const requests = [];
  const metaWithSources = {
    priority: ["direct", "us"],
    fallback: "us",
    rulesets: [
      {
        name: "direct",
        sources: [
          {
            id: "direct/sukkaw-lan",
            name: "SukkaW/Surge:lan",
            kind: "clash",
            artifacts: [
              {
                path: "sources/direct/sukkaw-lan.domain.list",
                behavior: "domain",
                format: "text",
                rule_count: 1,
                bytes: 12,
              },
              {
                path: "sources/direct/sukkaw-lan.ipcidr.list",
                behavior: "ipcidr",
                format: "text",
                rule_count: 1,
                bytes: 14,
              },
            ],
          },
          {
            id: "direct/empty",
            name: "custom:empty",
            kind: "domain-file",
            path: "overrides/empty.txt",
          },
        ],
      },
      {
        name: "us",
        sources: [
          {
            id: "us/v2fly-ai",
            name: "v2fly:ai",
            kind: "v2fly",
            lists: ["anthropic"],
            artifacts: [
              {
                path: "sources/us/v2fly-ai.domain.list",
                behavior: "domain",
                format: "text",
                rule_count: 1,
                bytes: 12,
              },
              {
                path: "sources/us/v2fly-ai.classical.txt",
                behavior: "classical",
                format: "text",
                rule_count: 1,
                bytes: 20,
              },
            ],
          },
        ],
      },
    ],
    artifacts: [
      {
        path: "direct.domain.list",
        ruleset: "direct",
        behavior: "domain",
        format: "text",
        rule_count: 1,
      },
      {
        path: "us.domain.list",
        ruleset: "us",
        behavior: "domain",
        format: "text",
        rule_count: 1,
      },
    ],
  };

  const store = createRulesetStore({
    baseUrl: "https://rules.example/",
    fetcher: async (url) => {
      requests.push(url);
      if (url.endsWith("stats.json")) return response(JSON.stringify(metaWithSources));
      if (url.endsWith("sources/direct/sukkaw-lan.domain.list")) return response("+.local\n");
      if (url.endsWith("sources/direct/sukkaw-lan.ipcidr.list")) return response("100.64.0.0/10\n");
      if (url.endsWith("sources/us/v2fly-ai.domain.list")) return response("+.claude.ai\n");
      if (url.endsWith("sources/us/v2fly-ai.classical.txt"))
        return response("PROCESS-NAME,claude\n");
      throw new Error(`unexpected request ${url}`);
    },
  });

  const sources = await store.listSources();
  assert.deepEqual(
    sources.map((s) => [s.id, s.ruleset]),
    [
      ["direct/sukkaw-lan", "direct"],
      ["direct/empty", "direct"],
      ["us/v2fly-ai", "us"],
    ],
  );

  // Empty source returns empty entries with zero extra fetches.
  assert.deepEqual(await store.loadSourceRules("direct/empty"), []);
  await assert.rejects(store.getSource("missing/id"), /not present in stats.json/);

  // IP query fetches only ipcidr and classical upstream artifacts, skipping domain lists.
  const ipLoaded = await store.loadAllSourcesForQuery("ip");
  assert.deepEqual(
    ipLoaded.map((item) => [item.source.id, item.entries.map((e) => e.type)]),
    [
      ["direct/sukkaw-lan", ["IP-CIDR"]],
      ["direct/empty", []],
      ["us/v2fly-ai", ["PROCESS-NAME"]],
    ],
  );
  assert.ok(!requests.some((url) => url.endsWith(".domain.list")));

  // Loading full source reuses already-cached ipcidr file and only fetches domain file once.
  const [lanA, lanB] = await Promise.all([
    store.loadSourceRules("direct/sukkaw-lan"),
    store.loadSourceRules("direct/sukkaw-lan"),
  ]);
  assert.equal(lanA, lanB);
  assert.deepEqual(
    lanA.map((e) => e.raw),
    ["+.local", "100.64.0.0/10"],
  );
  assert.equal(
    requests.filter((u) => u.endsWith("sources/direct/sukkaw-lan.ipcidr.list")).length,
    1,
  );
});
