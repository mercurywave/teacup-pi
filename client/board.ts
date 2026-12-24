export type BoardStatus = "ideas" | "staging" | "runnable" | "review" | "done";

export interface PositionedTask {
  id: string;
  status: BoardStatus;
  position: number;
}

export function columnTasks<T extends PositionedTask>(tasks: T[], status: BoardStatus): T[] {
  return tasks.filter((task) => task.status === status)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

export function dropPosition<T extends PositionedTask>(
  tasks: T[], task: T, status: BoardStatus, index: number,
): { status: BoardStatus; position: number } | null {
  const source = columnTasks(tasks, task.status);
  const originalIndex = source.findIndex((item) => item.id === task.id);
  const target = columnTasks(tasks, status).filter((item) => item.id !== task.id);
  const destination = Math.max(0, Math.min(index, target.length));
  if (status === task.status && destination === originalIndex) return null;

  // The server inserts after an equal position when moving down within a column.
  const movingDown = status === task.status && destination > originalIndex;
  const position = movingDown
    ? target[destination - 1].position
    : destination < target.length ? target[destination].position : (target.at(-1)?.position ?? 0) + 1;
  return { status, position };
}
