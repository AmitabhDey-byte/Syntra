export function githubIssueBinding(description) {
  if(typeof description!=='string')return null;
  const match=description.match(/\n\nGitHub issue: (https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9]\d*))\nBase commit: ([a-f0-9]{40})\nPublic regression artifact: (tests\/syntra-issue-\3\.json)$/);
  return match?{url:match[1],repository:match[2],number:Number(match[3]),baseCommit:match[4],regressionPath:match[5]}:null;
}
