export type HeadRepositoryTarget = {
  owner: string;
  name: string;
  githubRepositoryId: number | null;
};
type Head = { headRepository: string | null; headRepositoryId: number | null };

export function githubHeadRepository(value: unknown): Head {
  const unknownHead = { headRepository: null, headRepositoryId: null };
  if (
    !value ||
    typeof value !== "object" ||
    !("full_name" in value) ||
    typeof value.full_name !== "string"
  )
    return unknownHead;
  const id = "id" in value ? value.id : undefined;
  if (id !== undefined && (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0))
    return unknownHead;
  return { headRepository: value.full_name, headRepositoryId: id ?? null };
}

// A webhook's repository identifies the destination, not necessarily the branch owner.
export function isLocalHead(repository: HeadRepositoryTarget | undefined, head: Head) {
  if (!repository) return false;
  return (
    head.headRepository?.toLowerCase() === `${repository.owner}/${repository.name}`.toLowerCase() &&
    (repository.githubRepositoryId === null ||
      repository.githubRepositoryId === head.headRepositoryId)
  );
}
