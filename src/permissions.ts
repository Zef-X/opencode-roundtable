// opencode-roundtable — OpenCode 2.x agent permission rules

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface ResearchToolOptions {
  enabled: boolean;
  enableBash: boolean;
  enableWrite: boolean;
  enableEdit: boolean;
}

export interface ResearchToolMap {
  read: boolean;
  glob: boolean;
  grep: boolean;
  webfetch: boolean;
  websearch: boolean;
  task: boolean;
  write: boolean;
  edit: boolean;
  bash: boolean;
  todowrite: boolean;
  todoread: boolean;
}

const BASE_AGENT_POLICY: PermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
];

const ENV_READ_RULES: PermissionRule[] = [
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
];

export function researchPermissions(options: ResearchToolOptions): PermissionRule[] {
  if (!options.enabled) {
    return [{ action: "*", resource: "*", effect: "deny" }];
  }
  const rules: PermissionRule[] = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    ...ENV_READ_RULES.map((rule) => ({ ...rule })),
    { action: "glob", resource: "*", effect: "allow" },
    { action: "grep", resource: "*", effect: "allow" },
    { action: "webfetch", resource: "*", effect: "allow" },
    { action: "websearch", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
  ];
  if (options.enableBash) {
    rules.push({ action: "shell", resource: "*", effect: "allow" });
  }
  if (options.enableWrite || options.enableEdit) {
    rules.push({ action: "edit", resource: "*", effect: "allow" });
  }
  return rules;
}

export function researchTools(options: ResearchToolOptions): ResearchToolMap {
  if (!options.enabled) {
    return {
      read: false,
      glob: false,
      grep: false,
      webfetch: false,
      websearch: false,
      task: false,
      write: false,
      edit: false,
      bash: false,
      todowrite: false,
      todoread: false,
    };
  }
  return {
    read: true,
    glob: true,
    grep: true,
    webfetch: true,
    websearch: true,
    task: true,
    write: options.enableWrite,
    edit: options.enableEdit,
    bash: options.enableBash,
    todowrite: false,
    todoread: false,
  };
}

function sameRule(a: PermissionRule, b: PermissionRule): boolean {
  return a.action === b.action && a.resource === b.resource && a.effect === b.effect;
}

export function mergePermissions(
  pluginRules: readonly PermissionRule[],
  existing: readonly PermissionRule[] | undefined,
): PermissionRule[] {
  const userRules = (existing ?? [])
    .filter((rule) => !BASE_AGENT_POLICY.some((base) => sameRule(rule, base)))
    .map((rule) => ({ ...rule }));
  return [
    ...pluginRules.map((rule) => ({ ...rule })),
    ...userRules,
  ];
}
