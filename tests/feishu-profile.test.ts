import { expect, it } from "vitest";
import { createFeishuChatProfileModule } from "../src/modules/protocol-im/feishu-profile.js";

it("makes card options and details conditional", () => {
  const fragment = createFeishuChatProfileModule({ cardFormatHint: true }).promptFragment?.() ?? "";
  expect(fragment).toContain("Only when the user must choose among concrete alternatives");
  expect(fragment).toContain("Pure reports, answers, and confirmations need no options");
  expect(fragment).toContain("when they are long enough to affect readability");
  expect(fragment).toContain("Keep short lists expanded");
});
