import type { AssistantProviderName, AssistantRankInput, AssistantRanking } from '../types';

export interface AssistantProvider {
  readonly name: AssistantProviderName;
  rank(input: AssistantRankInput): Promise<AssistantRanking>;
}
