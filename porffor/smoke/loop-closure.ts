async function runMutation(action: () => boolean): Promise<boolean> {
  return action();
}

function captureCandidates(agents: { updatedAt: number }[]) {
  const candidates: { isEligible(): boolean; closeIfEligible(): Promise<boolean> }[] = [];
  for (const agent of agents) {
    const updatedAt = agent.updatedAt;
    const isEligible = () => agent.updatedAt === updatedAt;
    candidates.push({
      isEligible,
      closeIfEligible: async () => Boolean(await runMutation(() => isEligible())),
    });
  }
  return candidates;
}

const agents = [{ updatedAt: 1 }, { updatedAt: 2 }];
const candidates = captureCandidates(agents);
if (!candidates[0].isEligible() || !candidates[1].isEligible()) {
  throw new Error("Each candidate must keep its captured timestamp");
}
if (!(await candidates[0].closeIfEligible())) {
  throw new Error("The close callback must see the captured timestamp");
}
agents[0].updatedAt = 3;
if ((await candidates[0].closeIfEligible()) || !(await candidates[1].closeIfEligible())) {
  throw new Error("Activity must invalidate only the affected candidate");
}
