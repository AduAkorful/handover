import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createChannelDesk } from "../src/index.ts";

const waiting = {
  is_acceptor: true, channel_id: "0x01", pubkey: "02aa", remote_balance: "0x64", channel_outpoint: null, failure_detail: null,
  funding_udt_type_script: null, state: { state_name: "NegotiatingFunding", state_flags: "" },
};

test("only connections still waiting for an answer are listed", async () => {
  const channels = [
    waiting,
    { ...waiting, channel_id: "0x02", is_acceptor: false },
    { ...waiting, channel_id: "0x03", state: { state_name: "NegotiatingFunding", state_flags: "THEIR_INIT_SENT|INIT_SENT" } }, // just answered
    { ...waiting, channel_id: "0x04", funding_udt_type_script: { code_hash: "0x" } },
    { ...waiting, channel_id: "0x05", failure_detail: "gone" },
    { ...waiting, channel_id: "0x06", state: { state_name: "ChannelReady" } },
  ];
  const calls: unknown[] = [];
  const desk = createChannelDesk(async (method: string, params: unknown) => { calls.push([method, params]); return { channels }; });
  assert.deepEqual(await desk.requests(), [{ channelId: "0x01", peerPubkey: "02aa", theirs: 100n }]);
  await desk.accept("0x01", 100n);
  assert.deepEqual(calls, [["list_channels", { only_pending: true }], ["accept_channel", { temporary_channel_id: "0x01", funding_amount: "0x64" }]]);
});
