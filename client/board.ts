export type BoardStatus = "ideas" | "staging" | "runnable" | "review" | "done";

export interface PositionedTask {
  id: string;
  status: BoardStatus;
  position: number;
  priority?: "high" | "low" | null;
}

export interface TaggedTask {
  tags: string[];
  status: BoardStatus;
  position: number;
  id: string;
  priority?: "high" | "low" | null;
}

export interface SearchedTask {
  title: string;
  description: string;
  comments: readonly { body: string }[];
}

export function filterSearchedTasks<T extends SearchedTask>(tasks: T[], query: string): T[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return tasks;
  return tasks.filter((task) => {
    const searchable = [
      task.title,
      task.description,
      ...task.comments.map((comment) => comment.body),
    ].join("\n").toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}

export function filterTaggedTasks<T extends TaggedTask>(
  tasks: T[], status: BoardStatus, includeTags: readonly string[] = [], excludeTags: readonly string[] = [],
): T[] {
  const include = new Set(includeTags.map((tag) => tag.toLocaleLowerCase()));
  const exclude = new Set(excludeTags.map((tag) => tag.toLocaleLowerCase()));
  return tasks.filter((task) => task.status === status).filter((task) => {
    const tags = new Set(task.tags.map((tag) => tag.toLocaleLowerCase()));
    return [...include].every((tag) => tags.has(tag)) && ![...exclude].some((tag) => tags.has(tag));
  }).sort((a, b) => priorityRank(a.priority, status) - priorityRank(b.priority, status) || a.position - b.position || a.id.localeCompare(b.id));
}

function priorityRank(priority: "high" | "low" | null | undefined, status: BoardStatus): number {
  if (status !== "runnable") return 0;
  if (priority === "high") return 0;
  if (priority === "low") return 2;
  return 1;
}

export function columnTasks<T extends PositionedTask>(tasks: T[], status: BoardStatus): T[] {
  return tasks.filter((task) => task.status === status)
    .sort((a, b) => priorityRank(a.priority, status) - priorityRank(b.priority, status) || a.position - b.position || a.id.localeCompare(b.id));
}

export function topColumnTasks<T extends PositionedTask>(tasks: T[], status: BoardStatus, limit = 10): T[] {
  return columnTasks(tasks, status).slice(0, limit);
}

export function paginatedColumnTasks<T extends PositionedTask>(
  tasks: T[], status: BoardStatus, page: number, pageSize = 20,
): T[] {
  const start = (Math.max(1, page) - 1) * pageSize;
  return columnTasks(tasks, status).slice(start, start + pageSize);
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
