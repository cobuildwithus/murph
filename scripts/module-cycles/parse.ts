import { parse, type ParserPlugin } from "@babel/parser";
import type * as t from "@babel/types";

// Per-file facts for the module evaluation-order analysis: which modules a file
// loads while it evaluates, what it exports, and which imported bindings its
// top-level code reads before the file finishes evaluating.

export type EdgeKind = "static" | "reexport" | "side-effect" | "require" | "dynamic";

export interface ImportBinding {
  /** Local name in the importing module. */
  local: string;
  /** Exported name in the source module; "*" for a namespace, "default" for default. */
  imported: string;
}

export interface Reexport {
  exported: string;
  imported: string;
}

export interface ModuleImport {
  specifier: string;
  kind: EdgeKind;
  line: number;
  bindings: ImportBinding[];
  /** For `export { a as b } from` and `export * from`: names this module re-exports. */
  reexports: Reexport[];
}

export type ExportKind = "function" | "class" | "const" | "let" | "var" | "enum" | "expression" | "reexport" | "unknown";

export interface ExportEntry {
  kind: ExportKind;
  local?: string;
}

export interface EagerRead {
  local: string;
  /** Property read through a namespace import, if any. */
  member?: string;
  line: number;
  /** "read" for a plain reference, "call" when it is invoked or constructed at top level. */
  use: "read" | "call";
  /** Chain of local functions entered from top level to reach this read. */
  via: string[];
}

export interface ParsedModule {
  file: string;
  imports: ModuleImport[];
  exports: Map<string, ExportEntry>;
  starReexports: string[];
  eagerReads: EagerRead[];
}

type ClassNode = t.ClassDeclaration | t.ClassExpression;

interface ModuleFacts {
  imports: ModuleImport[];
  exports: Map<string, ExportEntry>;
  starReexports: string[];
  declaredKinds: Map<string, ExportKind>;
  functions: Map<string, t.Node>;
  classes: Map<string, ClassNode>;
  importedLocals: Map<string, ImportBinding>;
}

const lineOf = (node: t.Node) => node.loc?.start.line ?? 0;
const nameOf = (node: t.Identifier | t.StringLiteral) => (node.type === "Identifier" ? node.name : node.value);
const isTypeOnly = (kind: string | null | undefined) => kind === "type" || kind === "typeof";
const isFunctionExpression = (node: t.Node): node is t.ArrowFunctionExpression | t.FunctionExpression =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

const WRAPPER_TYPES = new Set([
  "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "ParenthesizedExpression", "TSInstantiationExpression",
]);

export function unwrapExpression(node: t.Node): t.Node {
  let current = node;
  while (WRAPPER_TYPES.has(current.type)) current = (current as { expression: t.Node }).expression;
  return current;
}

function parserPlugins(file: string): ParserPlugin[] {
  const plugins: ParserPlugin[] = ["decorators-legacy", "importAttributes", "explicitResourceManagement"];
  if (/\.[mc]?tsx?$/u.test(file)) plugins.push(["typescript", {}]);
  if (/\.(?:tsx|jsx|[mc]?js)$/u.test(file)) plugins.push("jsx");
  return plugins;
}

export function parseModule(file: string, source: string): ParsedModule {
  const program = parse(source, { sourceType: "module", sourceFilename: file, plugins: parserPlugins(file) }).program;
  const facts: ModuleFacts = {
    imports: [],
    exports: new Map(),
    starReexports: [],
    declaredKinds: new Map(),
    functions: new Map(),
    classes: new Map(),
    importedLocals: new Map(),
  };
  for (const statement of program.body) {
    collectDeclarations(statement, facts);
    recordModuleSyntax(statement, facts);
  }
  resolveLocalExportKinds(facts);

  const eagerReads: EagerRead[] = [];
  const lazyImports: ModuleImport[] = [];
  new EagerWalker(facts, eagerReads, lazyImports).walkProgram(program);
  // import() and require() found anywhere become edges; only a top-level require is eager.
  facts.imports.push(...lazyImports);
  return { file, imports: facts.imports, exports: facts.exports, starReexports: facts.starReexports, eagerReads };
}

// ---------------------------------------------------------------------------
// Imports, exports and declarations

function recordModuleSyntax(statement: t.Statement, facts: ModuleFacts) {
  switch (statement.type) {
    case "ImportDeclaration":
      recordImport(statement, facts);
      return;
    case "ExportAllDeclaration":
      // `export * as ns from` parses as a named export with a namespace specifier.
      if (statement.exportKind === "type") return;
      facts.starReexports.push(statement.source.value);
      facts.imports.push({ specifier: statement.source.value, kind: "reexport", line: lineOf(statement), bindings: [], reexports: [{ exported: "*", imported: "*" }] });
      return;
    case "ExportNamedDeclaration":
      recordExportNamed(statement, facts);
      return;
    case "ExportDefaultDeclaration":
      if (statement.declaration.type !== "TSDeclareFunction") facts.exports.set("default", defaultExportEntry(statement.declaration));
      return;
    case "TSImportEqualsDeclaration":
      recordImportEquals(statement, facts);
      return;
    case "TSExportAssignment":
      facts.exports.set("default", { kind: "expression" });
      return;
    default:
      return;
  }
}

function importBindings(specifier: t.ImportDeclaration["specifiers"][number]): ImportBinding[] {
  if (specifier.type === "ImportDefaultSpecifier") return [{ local: specifier.local.name, imported: "default" }];
  if (specifier.type === "ImportNamespaceSpecifier") return [{ local: specifier.local.name, imported: "*" }];
  if (isTypeOnly(specifier.importKind)) return [];
  return [{ local: specifier.local.name, imported: nameOf(specifier.imported) }];
}

function recordImport(statement: t.ImportDeclaration, facts: ModuleFacts) {
  if (isTypeOnly(statement.importKind)) return;
  const bindings = statement.specifiers.flatMap(importBindings);
  // `import { type A } from "x"` still loads x under verbatimModuleSyntax, so the edge stays.
  const kind: EdgeKind = statement.specifiers.length === 0 ? "side-effect" : "static";
  facts.imports.push({ specifier: statement.source.value, kind, line: lineOf(statement), bindings, reexports: [] });
  for (const binding of bindings) facts.importedLocals.set(binding.local, binding);
}

function reexportOf(specifier: t.ExportNamedDeclaration["specifiers"][number]): Reexport[] {
  if (specifier.type === "ExportDefaultSpecifier") return [{ exported: specifier.exported.name, imported: "default" }];
  if (specifier.type === "ExportNamespaceSpecifier") return [{ exported: nameOf(specifier.exported), imported: "*" }];
  if (specifier.exportKind === "type") return [];
  return [{ exported: nameOf(specifier.exported), imported: specifier.local.name }];
}

function recordExportNamed(statement: t.ExportNamedDeclaration, facts: ModuleFacts) {
  if (statement.exportKind === "type") return;
  if (statement.source) {
    const reexports = statement.specifiers.flatMap(reexportOf);
    for (const reexport of reexports) facts.exports.set(reexport.exported, { kind: "reexport" });
    if (reexports.length > 0) {
      facts.imports.push({ specifier: statement.source.value, kind: "reexport", line: lineOf(statement), bindings: [], reexports });
    }
    return;
  }
  if (statement.declaration) {
    for (const [name, kind] of declarationNames(statement.declaration)) facts.exports.set(name, { kind, local: name });
    return;
  }
  for (const specifier of statement.specifiers) {
    if (specifier.type !== "ExportSpecifier" || specifier.exportKind === "type") continue;
    facts.exports.set(nameOf(specifier.exported), { kind: "unknown", local: specifier.local.name });
  }
}

function defaultExportEntry(declaration: t.ExportDefaultDeclaration["declaration"]): ExportEntry {
  if (declaration.type === "FunctionDeclaration") return declaration.id ? { kind: "function", local: declaration.id.name } : { kind: "function" };
  if (declaration.type === "ClassDeclaration") return declaration.id ? { kind: "class", local: declaration.id.name } : { kind: "class" };
  if (declaration.type === "Identifier") return { kind: "unknown", local: declaration.name };
  return { kind: "expression" };
}

function recordImportEquals(statement: t.TSImportEqualsDeclaration, facts: ModuleFacts) {
  if (statement.importKind === "type" || statement.moduleReference.type !== "TSExternalModuleReference") return;
  const binding = { local: statement.id.name, imported: "*" };
  facts.imports.push({ specifier: statement.moduleReference.expression.value, kind: "require", line: lineOf(statement), bindings: [binding], reexports: [] });
  facts.importedLocals.set(binding.local, binding);
}

/** `export { local }` takes the kind of the declaration it names, or is a re-export of an import. */
function resolveLocalExportKinds(facts: ModuleFacts) {
  for (const [name, entry] of facts.exports) {
    if (entry.kind !== "unknown" || !entry.local) continue;
    const declared = facts.declaredKinds.get(entry.local);
    if (declared) facts.exports.set(name, { kind: declared, local: entry.local });
    else if (facts.importedLocals.has(entry.local)) facts.exports.set(name, { kind: "reexport", local: entry.local });
  }
}

const variableKind = (kind: t.VariableDeclaration["kind"]): ExportKind => (kind === "var" ? "var" : kind === "let" ? "let" : "const");

function declarationNames(declaration: t.Declaration): [string, ExportKind][] {
  switch (declaration.type) {
    case "FunctionDeclaration":
      return declaration.id ? [[declaration.id.name, "function"]] : [];
    case "ClassDeclaration":
      return declaration.id ? [[declaration.id.name, "class"]] : [];
    case "VariableDeclaration": {
      const kind = variableKind(declaration.kind);
      return declaration.declarations.flatMap((declarator) => patternNames(declarator.id).map((name): [string, ExportKind] => [name, kind]));
    }
    case "TSEnumDeclaration":
      return declaration.declare || declaration.const ? [] : [[declaration.id.name, "enum"]];
    case "TSModuleDeclaration":
      return declaration.id.type === "Identifier" && !declaration.declare ? [[declaration.id.name, "var"]] : [];
    default:
      return [];
  }
}

function collectDeclarations(statement: t.Statement, facts: ModuleFacts) {
  const declaration = statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
    ? statement.declaration
    : statement;
  if (!declaration) return;
  if (declaration.type === "FunctionDeclaration" && declaration.id) {
    facts.declaredKinds.set(declaration.id.name, "function");
    facts.functions.set(declaration.id.name, declaration);
  } else if (declaration.type === "ClassDeclaration" && declaration.id) {
    facts.declaredKinds.set(declaration.id.name, "class");
    facts.classes.set(declaration.id.name, declaration);
  } else if (declaration.type === "VariableDeclaration") {
    collectVariables(declaration, facts);
  } else if (declaration.type === "TSEnumDeclaration" && !declaration.declare) {
    facts.declaredKinds.set(declaration.id.name, "enum");
  }
}

function collectVariables(declaration: t.VariableDeclaration, facts: ModuleFacts) {
  const kind = variableKind(declaration.kind);
  for (const declarator of declaration.declarations) {
    for (const name of patternNames(declarator.id)) facts.declaredKinds.set(name, kind);
    if (declarator.id.type !== "Identifier" || !declarator.init) continue;
    const init = unwrapExpression(declarator.init);
    if (isFunctionExpression(init)) facts.functions.set(declarator.id.name, init);
    else if (init.type === "ClassExpression") facts.classes.set(declarator.id.name, init);
  }
}

function patternNames(pattern: t.Node): string[] {
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((property) => patternNames(property.type === "RestElement" ? property.argument : property.value));
    case "ArrayPattern":
      return pattern.elements.flatMap((element) => (element ? patternNames(element) : []));
    case "AssignmentPattern":
      return patternNames(pattern.left);
    case "RestElement":
      return patternNames(pattern.argument);
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Code that runs while the module evaluates

/** Collection methods that call their callback before returning. */
const SYNC_CALLBACK_METHODS = new Set([
  "map", "flatMap", "filter", "forEach", "reduce", "reduceRight", "some", "every", "find", "findIndex",
  "findLast", "findLastIndex", "sort", "toSorted", "from", "fromAsync", "replace", "replaceAll",
]);
/** TypeScript nodes that carry runtime code; every other TS* node is erased. */
const RUNTIME_TS_TYPES = new Set([
  "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "TSInstantiationExpression",
  "TSEnumDeclaration", "TSEnumMember", "TSModuleDeclaration", "TSModuleBlock", "TSExportAssignment", "TSParameterProperty",
]);
const SKIP_KEYS = new Set([
  "type", "loc", "start", "end", "extra", "leadingComments", "trailingComments", "innerComments", "range",
  "typeAnnotation", "returnType", "typeParameters", "superTypeParameters", "typeArguments", "implements", "predicate",
]);

type Handler = (walker: EagerWalker, node: t.Node, via: string[], eager: boolean) => void;

const visitFunctionDefinition: Handler = (walker, node, via, eager) => walker.visitFunctionDefinition(node as t.Function, via, eager);
const visitCall: Handler = (walker, node, via, eager) => walker.visitCall(node as t.CallExpression | t.NewExpression, via, eager);
const visitMember: Handler = (walker, node, via, eager) => walker.visitMember(node as t.MemberExpression, via, eager);
const visitClassNode: Handler = (walker, node, via, eager) => walker.visitClassNode(node as ClassNode, via, eager);
const visitNothing: Handler = () => undefined;

const HANDLERS: Partial<Record<string, Handler>> = {
  CallExpression: visitCall,
  OptionalCallExpression: visitCall,
  NewExpression: visitCall,
  TaggedTemplateExpression: (walker, node, via, eager) => walker.visitTaggedTemplate(node as t.TaggedTemplateExpression, via, eager),
  ArrowFunctionExpression: visitFunctionDefinition,
  FunctionExpression: visitFunctionDefinition,
  FunctionDeclaration: visitFunctionDefinition,
  ObjectMethod: visitFunctionDefinition,
  ClassMethod: visitFunctionDefinition,
  ClassPrivateMethod: visitFunctionDefinition,
  ClassExpression: visitClassNode,
  ClassDeclaration: visitClassNode,
  Identifier: (walker, node, via, eager) => walker.readIdentifier(node as t.Identifier, via, eager),
  JSXIdentifier: (walker, node, via, eager) => walker.readIdentifier(node as t.JSXIdentifier, via, eager),
  MemberExpression: visitMember,
  OptionalMemberExpression: visitMember,
  // Only the object of `<ns.Component>` and the value of an attribute are code; names are not.
  JSXMemberExpression: (walker, node, via, eager) => walker.visit((node as t.JSXMemberExpression).object, via, eager),
  JSXAttribute: (walker, node, via, eager) => walker.visit((node as t.JSXAttribute).value, via, eager),
  ObjectProperty: (walker, node, via, eager) => {
    const property = node as t.ObjectProperty;
    if (property.computed) walker.visit(property.key, via, eager);
    walker.visit(property.value, via, eager);
  },
  VariableDeclarator: (walker, node, via, eager) => {
    const declarator = node as t.VariableDeclarator;
    walker.visitPatternDefaults(declarator.id, via, eager);
    walker.visit(declarator.init, via, eager);
  },
  LabeledStatement: (walker, node, via, eager) => walker.visit((node as t.LabeledStatement).body, via, eager),
  TSEnumMember: (walker, node, via, eager) => walker.visit((node as t.TSEnumMember).initializer, via, eager),
  BreakStatement: visitNothing,
  ContinueStatement: visitNothing,
  ExportSpecifier: visitNothing,
  ImportSpecifier: visitNothing,
  MetaProperty: visitNothing,
  JSXNamespacedName: visitNothing,
  JSXClosingElement: visitNothing,
};

const isNode = (value: unknown): value is t.Node => typeof value === "object" && value !== null && "type" in value;
const isInitializedField = (member: t.ClassBody["body"][number]): member is t.ClassProperty | t.ClassPrivateProperty | t.ClassAccessorProperty =>
  (member.type === "ClassProperty" || member.type === "ClassPrivateProperty" || member.type === "ClassAccessorProperty") && Boolean(member.value);

/**
 * Walks code that runs while the module evaluates: top-level statements, class
 * heritage and static members, decorators, immediately invoked functions,
 * callbacks handed to collection methods, and the bodies of local functions or
 * classes that top-level code calls or constructs. Function bodies that only run
 * later are walked only for their import() and require() edges.
 */
class EagerWalker {
  private readonly enteredFunctions = new Set<t.Node>();

  constructor(
    private readonly facts: ModuleFacts,
    private readonly reads: EagerRead[],
    private readonly lazyImports: ModuleImport[],
  ) {}

  walkProgram(program: t.Program) {
    for (const statement of program.body) this.walkTopLevel(statement);
  }

  private walkTopLevel(statement: t.Statement) {
    switch (statement.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "TSImportEqualsDeclaration":
        return;
      case "ExportNamedDeclaration":
        // `export { x }` and `export { x } from` read nothing; only a declaration runs.
        if (statement.declaration) this.visit(statement.declaration, [], true);
        return;
      case "ExportDefaultDeclaration":
        // `export default x` evaluates x; a default function declaration runs later.
        this.visit(statement.declaration, [], true);
        return;
      default:
        this.visit(statement, [], true);
    }
  }

  visit(node: t.Node | null | undefined, via: string[], eager: boolean): void {
    if (!node) return;
    if (node.type.startsWith("TS") && !RUNTIME_TS_TYPES.has(node.type)) return;
    const handler = HANDLERS[node.type];
    if (handler) handler(this, node, via, eager);
    else this.visitChildren(node, via, eager);
  }

  private visitChildren(node: t.Node, via: string[], eager: boolean) {
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      for (const child of Array.isArray(value) ? value : [value]) {
        if (isNode(child)) this.visit(child, via, eager);
      }
    }
  }

  private reference(name: string, node: t.Node, use: "read" | "call", via: string[], member?: string) {
    if (!this.facts.importedLocals.has(name)) return;
    this.reads.push({ local: name, line: lineOf(node), use, via, ...(member ? { member } : {}) });
  }

  /** Destructuring defaults (`const { a = X } = ...`) and computed keys run; the bound names do not. */
  visitPatternDefaults(pattern: t.Node, via: string[], eager: boolean): void {
    switch (pattern.type) {
      case "AssignmentPattern":
        this.visitPatternDefaults(pattern.left, via, eager);
        this.visit(pattern.right, via, eager);
        return;
      case "ObjectPattern":
        for (const property of pattern.properties) {
          if (property.type === "RestElement") continue;
          if (property.computed) this.visit(property.key, via, eager);
          this.visitPatternDefaults(property.value, via, eager);
        }
        return;
      case "ArrayPattern":
        for (const element of pattern.elements) if (element) this.visitPatternDefaults(element, via, eager);
        return;
      default:
        return;
    }
  }

  readIdentifier(node: t.Identifier | t.JSXIdentifier, via: string[], eager: boolean) {
    if (eager) this.reference(node.name, node, "read", via);
  }

  /** `ns.member` where ns is a namespace import. */
  private namespaceMember(node: t.Node): { object: t.Identifier; member: string | undefined } | undefined {
    if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return undefined;
    const object = unwrapExpression(node.object);
    if (object.type !== "Identifier" || this.facts.importedLocals.get(object.name)?.imported !== "*") return undefined;
    return { object, member: !node.computed && node.property.type === "Identifier" ? node.property.name : undefined };
  }

  visitMember(node: t.MemberExpression, via: string[], eager: boolean) {
    const namespace = eager ? this.namespaceMember(node) : undefined;
    if (namespace) this.reference(namespace.object.name, namespace.object, "read", via, namespace.member);
    else this.visit(node.object, via, eager);
    if (node.computed) this.visit(node.property, via, eager);
  }

  /** Defining a function runs nothing but an object method's computed key; the body waits. */
  visitFunctionDefinition(node: t.Function, via: string[], eager: boolean) {
    if (eager && node.type === "ObjectMethod" && node.computed) this.visit(node.key, via, true);
    this.visit(node.body, [], false);
    for (const param of node.params) this.visit(param, [], false);
  }

  private enterFunction(node: t.Node, via: string[]) {
    if (this.enteredFunctions.has(node)) return;
    this.enteredFunctions.add(node);
    const fn = node as t.Function;
    for (const param of fn.params) this.visit(param, via, true);
    this.visit(fn.body, via, true);
  }

  visitClassNode(node: ClassNode, via: string[], eager: boolean) {
    if (eager) {
      this.visitClass(node, via);
      return;
    }
    this.visit(node.superClass, [], false);
    for (const member of node.body.body) this.visit(member, [], false);
  }

  /** Class evaluation runs heritage, decorators, computed keys, static fields and static blocks. */
  private visitClass(node: ClassNode, via: string[]) {
    this.visit(node.superClass, via, true);
    for (const decorator of node.decorators ?? []) this.visit(decorator, via, true);
    for (const member of node.body.body) this.visitClassMember(member, via);
  }

  private visitClassMember(member: t.ClassBody["body"][number], via: string[]) {
    for (const decorator of ("decorators" in member ? member.decorators : undefined) ?? []) this.visit(decorator, via, true);
    if ("computed" in member && member.computed && "key" in member) this.visit(member.key, via, true);
    if (isInitializedField(member) && member.static) this.visit(member.value, via, true);
    else if (member.type === "StaticBlock") for (const statement of member.body) this.visit(statement, via, true);
    else if (member.type === "ClassMethod" || member.type === "ClassPrivateMethod") this.visit(member, [], false);
  }

  /** Instance construction runs field initializers and the constructor. */
  private visitConstruction(node: ClassNode, via: string[]) {
    for (const member of node.body.body) {
      if (isInitializedField(member) && !member.static) this.visit(member.value, via, true);
      else if (member.type === "ClassMethod" && member.kind === "constructor") this.enterFunction(member, via);
    }
  }

  visitCall(node: t.CallExpression | t.NewExpression, via: string[], eager: boolean) {
    if (node.callee.type === "Import") {
      this.recordLazyImport(node, "dynamic");
      for (const argument of node.arguments) this.visit(argument, via, eager);
      return;
    }
    if (node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments[0]?.type === "StringLiteral") {
      this.recordLazyImport(node, eager ? "require" : "dynamic");
      return;
    }
    if (!eager) {
      this.visitChildren(node, via, false);
      return;
    }
    const callee = unwrapExpression(node.callee);
    this.visitCallee(node, callee, via);
    this.visitArguments(node, callee, via);
  }

  private recordLazyImport(node: t.CallExpression | t.NewExpression, kind: EdgeKind) {
    const source = node.arguments[0];
    if (source?.type !== "StringLiteral") return;
    this.lazyImports.push({ specifier: source.value, kind, line: lineOf(node), bindings: [], reexports: [] });
  }

  private visitCallee(node: t.CallExpression | t.NewExpression, callee: t.Node, via: string[]) {
    if (callee.type === "Identifier") {
      this.callLocal(callee, node.type === "NewExpression", via);
      return;
    }
    const namespace = this.namespaceMember(callee);
    if (namespace) this.reference(namespace.object.name, namespace.object, "call", via, namespace.member);
    else if (isFunctionExpression(callee)) this.enterFunction(callee, [...via, "(iife)"]);
    else this.visit(node.callee, via, true);
  }

  private callLocal(callee: t.Identifier, constructs: boolean, via: string[]) {
    this.reference(callee.name, callee, "call", via);
    const fn = this.facts.functions.get(callee.name);
    if (fn) this.enterFunction(fn, [...via, callee.name]);
    const localClass = this.facts.classes.get(callee.name);
    if (localClass && constructs) this.visitConstruction(localClass, [...via, `new ${callee.name}`]);
  }

  /** A callback handed to a collection method at top level runs while the module evaluates. */
  private visitArguments(node: t.CallExpression | t.NewExpression, callee: t.Node, via: string[]) {
    const method = callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier"
      && SYNC_CALLBACK_METHODS.has(callee.property.name) ? callee.property.name : undefined;
    for (const argument of node.arguments) {
      const callback = method ? this.callbackOf(argument) : undefined;
      if (callback) this.enterFunction(callback.fn, [...via, `.${method}(${callback.name})`]);
      else this.visit(argument, via, true);
    }
  }

  private callbackOf(argument: t.Node): { fn: t.Node; name: string } | undefined {
    const inner = unwrapExpression(argument);
    if (isFunctionExpression(inner)) return { fn: inner, name: "" };
    const local = inner.type === "Identifier" ? this.facts.functions.get(inner.name) : undefined;
    return local && inner.type === "Identifier" ? { fn: local, name: inner.name } : undefined;
  }

  visitTaggedTemplate(node: t.TaggedTemplateExpression, via: string[], eager: boolean) {
    const tag = unwrapExpression(node.tag);
    if (eager && tag.type === "Identifier") this.callLocal(tag, false, via);
    else this.visit(node.tag, via, eager);
    this.visit(node.quasi, via, eager);
  }
}
