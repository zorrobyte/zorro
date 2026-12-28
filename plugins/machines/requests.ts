import { type Command, isCommand, isConsequences, isId, type Machine } from "./settings.ts";

type Operation = { commandId: string } | { command: string; consequences: string };
export type Candidate = { machineId: string; requestId?: string } & Operation;

export const refused = "Machine operation refused. ";

export class Refusal extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function requestOf(body: Record<string, unknown>, acceptsRequestId: boolean): Candidate {
  const { machineId, commandId, command, consequences, requestId } = body;
  const fields = [
    "machineId",
    "commandId",
    "command",
    "consequences",
    ...(acceptsRequestId ? ["requestId"] : []),
  ];
  if (Object.keys(body).some((key) => !fields.includes(key)))
    throw new Refusal("The request has an unknown field.");
  if (!isId(machineId)) throw new Refusal("Choose a configured machine ID.");
  if (requestId !== undefined && (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(requestId)))
    throw new Refusal("The request ID is invalid.");
  const target = { machineId, ...(requestId === undefined ? {} : { requestId }) };
  if (commandId !== undefined) {
    if (!isId(commandId) || command !== undefined || consequences !== undefined)
      throw new Refusal("Choose a named command or provide one exact command with its consequences.");
    return { ...target, commandId };
  }
  if (!isCommand(command) || !isConsequences(consequences))
    throw new Refusal(
      "Enter one exact command within 8,192 bytes and describe its consequences within 2,000 bytes.",
    );
  return { ...target, command, consequences };
}

export type OperationDetails = Pick<Command, "command" | "consequences" | "timeoutMs"> & {
  commandId?: string;
  commandLabel?: string;
};

export function operationFor(candidate: Candidate, machine: Machine, scheduled: boolean): OperationDetails {
  if (scheduled && (!machine.allowScheduled || !("commandId" in candidate)))
    throw new Refusal("This machine requires an owner request for this operation.", 403);
  if ("commandId" in candidate) {
    const entry = machine.commands.find(({ id }) => id === candidate.commandId);
    if (!entry) throw new Refusal("This machine does not have that named command.", 404);
    return {
      commandId: entry.id,
      commandLabel: entry.label,
      command: entry.command,
      consequences: entry.consequences,
      timeoutMs: entry.timeoutMs,
    };
  }
  if (!machine.allowOneOff) throw new Refusal("One-off commands are disabled for this machine.", 403);
  return { command: candidate.command, consequences: candidate.consequences, timeoutMs: machine.timeoutMs };
}
