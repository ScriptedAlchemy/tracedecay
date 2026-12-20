import { profileRows } from "../profilePack";

type SessionRow = {
  session_id: string;
  provider?: string;
  project_path?: string;
  parent_session_id?: string | null;
};
type MessageRow = {
  session_id: string;
  kind?: string;
  model?: string;
  tool_names?: string[] | string | null;
};
type ObservationRow = { session_id?: string; kind?: string };

export const TRACEDECAY_PROJECT_ID = "proj_ae394425f7837d4f";
export const tracedecaySessions = profileRows<SessionRow>(`${TRACEDECAY_PROJECT_ID}/sessions.json`);
export const tracedecayMessages = profileRows<MessageRow>(`${TRACEDECAY_PROJECT_ID}/messages-spine.json`);
export const tracedecayObservations = profileRows<ObservationRow>(`${TRACEDECAY_PROJECT_ID}/observations-slim.json`);
