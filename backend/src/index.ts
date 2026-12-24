import { createApp } from "./app.ts";
import { authenticate } from "./authenticate.ts";

export default createApp(authenticate);
