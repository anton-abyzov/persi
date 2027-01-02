// Clears the variables the app gives a thread's shell. Run from an agent's
// thread, the suite would otherwise inherit that thread's identity and
// credentials, and the CLI under test would act as that thread (refusing
// owner commands, presenting its credential). Tests that need one set it
// with vi.stubEnv.
for (const name of Object.keys(process.env)) {
  const upper = name.toUpperCase();
  if (
    upper === "SPECWEAVE_STUDIO_THREAD_ID" ||
    upper === "SPECWITHCODE_STUDIO_MCP_AUTHORIZATION" ||
    upper.startsWith("SPECWITHCODE_THREAD_MCP_") ||
    upper.startsWith("STUDIO_ACP_MCP_")
  ) {
    delete process.env[name];
  }
}
