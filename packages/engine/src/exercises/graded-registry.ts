/**
  本轮是否已交过这道题。

  讲解模式的资格只对「刚提交过的这一题」生效：进程重启后需要重新提交。
  这里只记 id，不落库——判分流程本身没有可查的提交记录，另建一张表要连带复习排期一起改。
*/
const graded = new Set<string>();

const keyOf = (repositoryId: string, exerciseId: string): string => `${repositoryId}\u0000${exerciseId}`;

export function markExerciseGraded(repositoryId: string, exerciseId: string): void {
  graded.add(keyOf(repositoryId, exerciseId));
}

export function isExerciseGraded(repositoryId: string, exerciseId: string): boolean {
  return graded.has(keyOf(repositoryId, exerciseId));
}
