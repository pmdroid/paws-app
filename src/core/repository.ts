export type RepositoryBinding = {
  owner: string;
  repo: string;
  remoteUrl: string;
};

export type CandidateRepository = { hostname: string; repositoryFullName: string };

export type RepositorySuggestion = CandidateRepository & { confidence: number };

export type RepositoryHints = {
  mentions: string[];
  issueLabels: string[];
  parentLabels: string[];
  projectLabels: string[];
};
