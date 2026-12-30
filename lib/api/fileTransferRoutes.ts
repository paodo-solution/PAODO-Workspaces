// HTTP transport for tar transfers (workspace and drive); the rules live in lib/operations/files/transfer.ts.
// `versioning` is a parameter: workspaces fail a push that left no snapshot, drives have no history.
import { NextResponse } from "next/server";
import { Readable } from "stream";
import { appErrorResponse, errorResponse, requestIdOf, statusForCode } from "@/lib/api/errorResponse";
import { publicErrorBody } from "@/lib/errors/appError";
import { createLogger } from "@/lib/infra/logger";
import type { FileBackend } from "@/lib/files/backend";
import { auditFiles } from "@/lib/files/audit";
import {
  collectTransfer,
  packTransfer,
  putTransfer,
  TRANSFER_MEDIA_TYPE,
  TransferApplyError,
  transferApplyAppError,
  type PutTransferReceipt,
} from "@/lib/operations/files/transfer";

/** How a versioned space records what a push did. Omitted entirely by a space that keeps no history. */
export interface TransferVersioning {
  // Runs after staging, before applying, so another client's pending burst becomes its own revision.
  beforeApply(): Promise<void>;
  /** Record a revision covering what was applied: its sha, or `false` when it could not be recorded. */
  commit(receipt: PutTransferReceipt): Promise<string | false>;
}

export function changed(receipt: PutTransferReceipt): number {
  return receipt.created.length + receipt.overwritten.length;
}

export async function getFileTransfer(request: Request, be: FileBackend): Promise<Response> {
  const log = createLogger("api").child(be.logContext);
  const source = new URL(request.url).searchParams.get("path") ?? ".";

  try {
    const items = await collectTransfer(be.dir, source);
    const stream = packTransfer(items);
    // Logged once the stream closes, `aborted` when the client left or the archive failed part-way.
    let ended = false;
    stream.once("end", () => (ended = true));
    stream.once("close", () => {
      const files = items.filter((item) => item.type === "file");
      const bytes = files.reduce((n, f) => n + f.size, 0);
      auditFiles(be, "files_pulled", { source, files: files.length, bytes, ...(ended ? {} : { outcome: "aborted" }) });
    });
    return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
      headers: {
        "Content-Type": TRANSFER_MEDIA_TYPE,
        "Content-Disposition": 'attachment; filename="paodo-transfer.tar"',
        "X-PAODO-Transfer-Version": "1",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const known = appErrorResponse(err, request);
    if (known) return known;
    log.error(
      { event: "file_transfer_export_failed", outcome: "transfer_not_exported", err, source },
      "failed to export transfer",
    );
    return errorResponse("INTERNAL_ERROR", "The transfer could not be exported", { request });
  }
}

export async function putFileTransfer(
  request: Request,
  be: FileBackend,
  versioning?: TransferVersioning,
): Promise<Response> {
  const log = createLogger("api").child(be.logContext);
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== TRANSFER_MEDIA_TYPE) {
    return errorResponse("INVALID_REQUEST", `Content-Type must be ${TRANSFER_MEDIA_TYPE}`, {
      request,
      details: { field: "content-type" },
    });
  }
  if (!request.body) {
    return errorResponse("INVALID_REQUEST", "A transfer body is required", { request, details: { field: "body" } });
  }

  const dest = new URL(request.url).searchParams.get("dest");
  let receipt: PutTransferReceipt;
  try {
    receipt = await putTransfer(
      be.dir,
      dest,
      Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]),
      {
        ...(versioning ? { beforeApply: () => versioning.beforeApply() } : {}),
        ...(be.checkTransfer ? { check: be.checkTransfer } : {}),
      },
    );
  } catch (err) {
    if (err instanceof TransferApplyError) {
      const operationError = transferApplyAppError(err);
      // Whatever landed before the failure is real and has to be recoverable, so it is committed even
      // though the call is about to fail.
      const partial = versioning && changed(err.receipt) > 0 ? await versioning.commit(err.receipt) : undefined;
      if (changed(err.receipt) > 0) auditPush(be, dest, err.receipt, partial, "partially_applied");
      const code = operationError?.code ?? "INTERNAL_ERROR";
      if (!operationError) {
        log.error(
          {
            event: "file_transfer_import_failed",
            outcome: "transfer_partially_applied",
            dest,
            err: err.operationError,
          },
          "failed while applying transfer",
        );
      }
      const body = {
        ...publicErrorBody(code, operationError?.message ?? "The transfer could not be fully applied", {
          details: operationError?.details,
          requestId: requestIdOf(request),
        }),
        ...err.receipt,
      };
      return NextResponse.json(body, { status: statusForCode(code), headers: { "Cache-Control": "no-store" } });
    }

    const known = appErrorResponse(err, request);
    if (known) return known;
    log.error(
      { event: "file_transfer_import_failed", outcome: "transfer_not_applied", dest, err },
      "failed to import transfer",
    );
    return errorResponse("INTERNAL_ERROR", "The transfer could not be imported", { request });
  }

  const snapshot = versioning ? await versioning.commit(receipt) : undefined;
  auditPush(be, dest, receipt, snapshot, snapshot === false ? "applied_without_snapshot" : "succeeded");
  if (snapshot === false) {
    // The files landed, but there is no revision to undo them with. Worth failing the call over: a
    // push that overwrote a tree and left no way back is not the operation the caller asked for.
    return NextResponse.json(
      {
        ...publicErrorBody("INTERNAL_ERROR", "The transfer was applied but its snapshot could not be created", {
          requestId: requestIdOf(request),
        }),
        ...receipt,
      },
      { status: statusForCode("INTERNAL_ERROR"), headers: { "Cache-Control": "no-store" } },
    );
  }
  return NextResponse.json({ ok: true, ...receipt }, { headers: { "Cache-Control": "no-store" } });
}

/** Every push that changed files leaves an audit line, even one whose call then fails. */
function auditPush(
  be: FileBackend,
  dest: string | null,
  receipt: PutTransferReceipt,
  snapshot: string | false | undefined,
  outcome: "succeeded" | "partially_applied" | "applied_without_snapshot",
): void {
  auditFiles(be, "files_pushed", {
    outcome,
    dest,
    created: receipt.created.length,
    overwritten: receipt.overwritten.length,
    ignored: receipt.ignored.length,
    ...(snapshot ? { snapshot: snapshot.slice(0, 7) } : {}),
  });
}
