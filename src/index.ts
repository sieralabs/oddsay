// Placeholder input so `tsc --noEmit` has at least one file to typecheck while
// the apps/* and packages/* modules are still empty. Keep this file until the
// root tsconfig gains another input (or its "include" is widened to cover the
// workspaces); removing it while "include" is ["src"] makes tsc fail (TS18003).
export {};
