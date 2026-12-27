// Security: Official release asset digests: https://github.com/gitleaks/gitleaks/releases/expanded_assets/v8.30.1
// Security: OSV asset digests: https://github.com/google/osv-scanner/releases/expanded_assets/v2.8.1
export const tools = [
  {
    name: "gitleaks",
    version: "8.30.1",
    downloads: {
      x64: {
        url: "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
        sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
        archiveMember: "gitleaks",
      },
      arm64: {
        url: "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_arm64.tar.gz",
        sha256: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
        archiveMember: "gitleaks",
      },
    },
    trustedFiles: [
      {
        path: "scan.toml",
        content: "[extend]\nuseDefault = true\n",
      },
      {
        path: "ignore",
        content: "",
      },
      {
        path: "report.tmpl",
        content:
          '[{{range $i, $f := .}}{{if $i}},{{end}}{"File":{{toJson $f.File}},"RuleID":{{toJson $f.RuleID}},"StartLine":{{$f.StartLine}},"Commit":{{toJson $f.Commit}}}{{end}}]\n',
      },
    ],
    discardStderr: true,
    requiresFullHistory: true,
    outputJsonFields: [
      { name: "File", type: "string" },
      { name: "RuleID", type: "string" },
      { name: "StartLine", type: "integer" },
      { name: "Commit", type: "string" },
    ],
    refuseCandidateFiles: [".gitleaksignore"],
  },
  {
    name: "osv-scanner",
    version: "2.8.1",
    downloads: {
      x64: {
        url: "https://github.com/google/osv-scanner/releases/download/v2.8.1/osv-scanner_linux_amd64",
        sha256: "57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f",
      },
      arm64: {
        url: "https://github.com/google/osv-scanner/releases/download/v2.8.1/osv-scanner_linux_arm64",
        sha256: "883a9bd165b837e92a745ec87d7a307d663420009f553d1a78415a399a7d63fc",
      },
    },
    discardStderr: true,
    httpsHosts: ["api.osv.dev"],
    trustedFiles: [
      {
        path: "osv.toml",
        content: "# Paws uses the default OSV configuration.\n",
      },
    ],
  },
] as const;
