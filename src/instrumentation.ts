import type { Instrumentation } from "next";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.PERF_DIAG === "1") {
    const { startPerfDiag } = await import("@/lib/perfDiag");
    startPerfDiag();
  }
}

export const onRequestError: Instrumentation.onRequestError = async (err, _request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.PERF_DIAG !== "1") return;
  const { recordRequestError } = await import("@/lib/perfDiag");
  const rawCode =
    typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : null;
  const errorCode =
    rawCode && /^[A-Z0-9_-]{1,24}$/i.test(rawCode) ? rawCode : err instanceof Error ? err.name : "UnknownError";
  recordRequestError(context.routePath, context.routeType, errorCode);
};
