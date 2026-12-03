import { describe, expect, it } from "vitest";
import type { GarminRequest, GarminResult } from "../../src/garmin/account";
import { GarminClient, GarminError } from "../../src/garmin/client";

function fakeAccount(answer: (req: GarminRequest) => GarminResult = () => ({ ok: true, status: 200, contentType: "application/json", text: "{}" })) {
  const requests: GarminRequest[] = [];
  return {
    requests,
    request: async (req: GarminRequest) => {
      requests.push(req);
      return answer(req);
    },
  };
}

describe("GarminClient", () => {
  it("stops a read tool from sending anything but a GET, unless the call is declared harmless", async () => {
    const account = fakeAccount();
    const reader = new GarminClient(account, "get_something", true);

    await reader.get("/a-service/x");
    await expect(reader.post("/a-service/x", {})).rejects.toThrow(/read-only tool get_something attempted POST/);
    await expect(reader.put("/a-service/x", {})).rejects.toThrow();
    await expect(reader.delete("/a-service/x")).rejects.toThrow();
    await expect(reader.sendText("POST", "/a-service/x", "", "text/plain")).rejects.toThrow();
    await expect(reader.upload("/a-service/x", { filename: "f", data: new Uint8Array(1) })).rejects.toThrow();
    expect(account.requests.map((req) => req.method)).toEqual(["GET"]); // nothing else left the client

    await reader.post("/a-service/search", {}, { safeRead: true });
    const sent = account.requests.at(-1)!;
    expect(sent).toMatchObject({ method: "POST", readOnly: true, tool: "get_something" });
    expect("safeRead" in sent).toBe(false);
  });

  it("lets a write tool send changes and marks them as such", async () => {
    const account = fakeAccount();
    const writer = new GarminClient(account, "add_something");
    await writer.post("/a-service/x", { a: 1 });
    expect(account.requests[0]).toMatchObject({ method: "POST", json: { a: 1 }, readOnly: false, tool: "add_something" });
  });

  it("turns Garmin's answers into values or readable errors", async () => {
    const empty = new GarminClient(fakeAccount(() => ({ ok: true, status: 204, contentType: "", text: "" })));
    expect(await empty.get("/x")).toBeNull();

    const failing = new GarminClient(
      fakeAccount(() => ({ ok: true, status: 400, contentType: "application/json", text: '{"message":"Invalid date","secret":"do-not-show"}' })),
    );
    const error = await failing.get("/x").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GarminError);
    expect((error as GarminError).message).toBe("Garmin API error 400: Invalid date");

    const missing = new GarminClient(fakeAccount(() => ({ ok: true, status: 404, contentType: "text/html", text: "<html>nope</html>" })));
    expect(await missing.get("/x").catch((caught: GarminError) => caught.code)).toBe("not_found");

    const unlinked = new GarminClient(fakeAccount(() => ({ ok: false, code: "needs_relink", message: "relink" })));
    expect(await unlinked.get("/x").catch((caught: GarminError) => caught.code)).toBe("needs_relink");
  });
});
