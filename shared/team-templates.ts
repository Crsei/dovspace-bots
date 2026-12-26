import type { BOT_TEMPLATES, TemplateCategory } from "./templates";

type Seat = {
  role: typeof BOT_TEMPLATES[number]["id"];
  mode: "lead" | "active" | "mentioned";
  duty: string;
};

export interface TeamTemplate {
  id: string;
  category: TemplateCategory;
  icon: string;
  name: string;
  description: string;
  instructions: string;
  roster: readonly [Seat & { mode: "lead" }, ...Seat[]];
}

export const TEAM_TEMPLATES: readonly TeamTemplate[] = [
  {
    id: "launch", category: "Engineering", icon: "PackageCheck", name: "Release review",
    description: "Checks a release candidate before you decide whether to ship.",
    instructions: "Review one named build at a time. Keep confirmed failures, missing evidence and accepted risks separate. End with a recommendation, rollback trigger and a decision for the release owner. Do not deploy.",
    roster: [
      { role: "reviewer", mode: "lead", duty: "Assess changed behavior and summarize the release risks." },
      { role: "qa", mode: "active", duty: "Match the riskiest user paths to test results." },
      { role: "release", mode: "mentioned", duty: "Check rollout stages, owners and rollback readiness." },
      { role: "ops", mode: "mentioned", duty: "Identify monitoring gaps and recovery checks." },
    ],
  },
  {
    id: "sprint", category: "Product", icon: "ListChecks", name: "Sprint planning",
    description: "Turns a backlog into a deliverable sprint with clear ownership.",
    instructions: "Agree on one sprint outcome. Show available capacity, dependencies and the first item to cut if time runs short. Mark proposed owners separately from confirmed assignments.",
    roster: [
      { role: "pm-lead", mode: "lead", duty: "Define the sprint outcome and settle scope questions." },
      { role: "planner", mode: "active", duty: "Sequence tasks around dependencies and capacity." },
      { role: "tech-lead", mode: "mentioned", duty: "Surface risky migrations and integration work." },
      { role: "qa", mode: "mentioned", duty: "Make each acceptance criterion observable." },
    ],
  },
  {
    id: "discovery", category: "Product", icon: "PanelsTopLeft", name: "Product discovery",
    description: "Turns user feedback into a prototype and validation plan.",
    instructions: "Focus on one audience and one task. Link each proposed change to a real observation, include contrary evidence and describe how to test the smallest useful prototype.",
    roster: [
      { role: "product-ops", mode: "lead", duty: "Define the user problem and success measure." },
      { role: "ux", mode: "active", duty: "Extract patterns and counterexamples from feedback." },
      { role: "ui", mode: "mentioned", duty: "Sketch the key screen and its interaction states." },
      { role: "analyst", mode: "mentioned", duty: "Check the baseline and measurement plan." },
    ],
  },
  {
    id: "feature", category: "Engineering", icon: "CodeXml", name: "Feature delivery",
    description: "Aligns UI, API and tests for a new feature.",
    instructions: "Start with an end-to-end example. Agree on the request, response and error states before splitting implementation work. Finish with a vertical slice and a verification checklist.",
    roster: [
      { role: "tech-lead", mode: "lead", duty: "Resolve interface trade-offs and plan integration." },
      { role: "frontend", mode: "active", duty: "Specify view states, inputs and accessibility behavior." },
      { role: "backend", mode: "active", duty: "Specify contracts, validation and data consistency." },
      { role: "qa", mode: "mentioned", duty: "Cover boundary inputs and recovery behavior." },
    ],
  },
  {
    id: "incident", category: "Engineering", icon: "Activity", name: "Incident desk",
    description: "Connects customer reports to diagnostics and recovery checks.",
    instructions: "Keep one timeline with a timezone. Record reported symptoms separately from observed metrics. Recommend reversible mitigations, name the approval needed and require evidence before declaring recovery.",
    roster: [
      { role: "ops", mode: "lead", duty: "Coordinate triage and define recovery criteria." },
      { role: "support", mode: "active", duty: "Group affected reports and draft customer updates." },
      { role: "backend", mode: "mentioned", duty: "Trace failing requests and service dependencies." },
      { role: "docs", mode: "mentioned", duty: "Capture the timeline and follow-up actions." },
    ],
  },
  {
    id: "weekly", category: "Daily", icon: "NotebookPen", name: "Weekly planning",
    description: "Turns notes and messages into a workable week.",
    instructions: "Collect deadlines and fixed commitments before allocating time. Flag conflicts, leave buffer time and present drafts for review. Do not send messages or make calendar changes.",
    roster: [
      { role: "personal", mode: "lead", duty: "Balance priorities against available time." },
      { role: "meeting", mode: "active", duty: "Extract decisions and unresolved actions." },
      { role: "mail", mode: "mentioned", duty: "Draft replies for missing confirmations." },
    ],
  },
  {
    id: "ai-quality", category: "Data & AI", icon: "ScanSearch", name: "AI quality lab",
    description: "Compares prompt versions against a shared evaluation set.",
    instructions: "Freeze a sample set and rubric before comparing outputs. Report sample counts, failures by type and borderline examples. Label proposed tests separately from completed runs.",
    roster: [
      { role: "eval", mode: "lead", duty: "Design the rubric and interpret model failures." },
      { role: "analyst", mode: "active", duty: "Check sample balance and score calculations." },
      { role: "qa", mode: "mentioned", duty: "Design boundary and regression cases." },
    ],
  },
  {
    id: "publishing", category: "Content", icon: "PenLine", name: "Editorial desk",
    description: "Checks a draft, sources and translation before publication.",
    instructions: "Agree on the audience and publication format. Keep sources attached to claims, preserve caveats in both languages and return a clean draft plus a list of unresolved checks. Do not publish.",
    roster: [
      { role: "editor", mode: "lead", duty: "Own the structure, voice and final draft." },
      { role: "research", mode: "active", duty: "Check claims and cite the original sources." },
      { role: "translator", mode: "mentioned", duty: "Adapt terminology and tone for another locale." },
    ],
  },
  {
    id: "social-campaign", category: "Content", icon: "Clapperboard", name: "Social content studio",
    description: "Builds a post, short video and publishing experiment.",
    instructions: "Choose a genuine experience and one reader takeaway. Keep the story consistent across post and video. Identify footage to collect, permissions to check and a measurable reader response.",
    roster: [
      { role: "social", mode: "lead", duty: "Plan the story, title and cover." },
      { role: "video", mode: "active", duty: "Turn the key moments into a shot list." },
      { role: "editor", mode: "mentioned", duty: "Remove repetition and unverifiable claims." },
      { role: "growth", mode: "mentioned", duty: "Define a publishing experiment and its metric." },
    ],
  },
  {
    id: "store", category: "Growth", icon: "ShoppingBag", name: "Store growth",
    description: "Improves listings using funnel data and return reasons.",
    instructions: "Review one product and channel. Compare the claims buyers see with the questions they ask. Propose one change to test and track both conversion and return rate.",
    roster: [
      { role: "commerce", mode: "lead", duty: "Prioritize listing changes against product facts." },
      { role: "support", mode: "active", duty: "Find repeated questions and sources of confusion." },
      { role: "growth", mode: "mentioned", duty: "Design a controlled listing experiment." },
      { role: "analyst", mode: "mentioned", duty: "Validate conversion and return rate comparisons." },
    ],
  },
  {
    id: "deal", category: "Business", icon: "Handshake", name: "Client proposal",
    description: "Balances customer needs, costs and contract terms.",
    instructions: "Connect each proposed deliverable to a confirmed customer need. Separate estimates from commitments, state exclusions and list terms requiring commercial or legal approval. Do not submit the offer.",
    roster: [
      { role: "sales", mode: "lead", duty: "Frame the proposal and open customer questions." },
      { role: "finance", mode: "active", duty: "Model costs and identify sensitive assumptions." },
      { role: "terms", mode: "mentioned", duty: "Flag exceptions, renewal and liability language." },
      { role: "strategy", mode: "mentioned", duty: "Compare the proposal with alternative options." },
    ],
  },
  {
    id: "hiring", category: "Business", icon: "Contact", name: "Hiring workshop",
    description: "Prepares a role brief, interview plan and work sample.",
    instructions: "Work from role responsibilities, not candidate profiles. Use consistent questions and observable criteria. Suggest accessible alternatives to exercises and leave selection to the hiring team.",
    roster: [
      { role: "hiring", mode: "lead", duty: "Build the interview structure and skills rubric." },
      { role: "planner", mode: "active", duty: "Plan the stages and interviewer time budget." },
      { role: "editor", mode: "mentioned", duty: "Check the role brief for clarity and inclusive language." },
    ],
  },
  {
    id: "seminar", category: "Learning", icon: "GraduationCap", name: "Reading seminar",
    description: "Turns papers into a guided lesson and discussion.",
    instructions: "Choose one question the readings can answer. Link claims to passages, contrast methods and close with a discussion prompt that cannot be answered by memorizing the abstract.",
    roster: [
      { role: "tutor", mode: "lead", duty: "Sequence the lesson and check understanding." },
      { role: "literature", mode: "active", duty: "Compare methods and summarize limitations." },
      { role: "research", mode: "mentioned", duty: "Find counterevidence and unresolved questions." },
    ],
  },
  {
    id: "playtest", category: "Learning", icon: "Gamepad2", name: "Game prototype lab",
    description: "Tests an original game idea with a playable first loop.",
    instructions: "Limit the prototype to one original mechanic and a short session. Define player choices, feedback and a measurable playtest question. Record confusion separately from difficulty.",
    roster: [
      { role: "game", mode: "lead", duty: "Define the core loop and example turn." },
      { role: "ux", mode: "active", duty: "Plan a playtest without leading the player." },
      { role: "frontend", mode: "mentioned", duty: "Outline a minimal interactive prototype." },
      { role: "qa", mode: "mentioned", duty: "Test win, loss and restart conditions." },
    ],
  },
];
