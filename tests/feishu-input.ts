export function envelope(input: unknown) {
  if (typeof input !== "string") throw new Error("Expected a Feishu text envelope");
  return JSON.parse(input);
}

export function currentText(input: unknown): string {
  const message = envelope(input);
  return (message.operator_instruction ?? message.peer_message).text;
}
