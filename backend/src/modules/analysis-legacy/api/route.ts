import express from "express";
import { authenticateToken } from "../../../middleware/auth.js";
import {
  analyzePacController,
  resumeAskController,
  getSessionController,
  getHistoryController,
  deleteHistoryController,
  downloadRedlineController,
  saveRedlineToDriveController,
  approveExternalActionController,
  applyDriveWriteBackController,
  driveWriteBackStatusController,
  undoDriveWriteBackController,
  rejectExternalActionController,
  updateSessionSettingsController,
  getSourceTextController,
  getSectionLookupController,
} from "./controller.js";

const route = express.Router();

route.post("/run", authenticateToken, analyzePacController);
route.post("/resume-ask", authenticateToken, resumeAskController);
route.get("/history", authenticateToken, getHistoryController);
route.delete("/history/:jobId", authenticateToken, deleteHistoryController);
route.get("/session/:sessionId", authenticateToken, getSessionController);
route.patch("/session/:sessionId/settings", authenticateToken, updateSessionSettingsController);
route.get("/session/:sessionId/source/:docId", authenticateToken, getSourceTextController);
route.get("/session/:sessionId/section", authenticateToken, getSectionLookupController);
route.get("/session/:sessionId/redlines/:docId", authenticateToken, downloadRedlineController);
route.post("/session/:sessionId/redlines/:docId/save-to-drive", authenticateToken, saveRedlineToDriveController);
route.get("/session/:sessionId/redlines/:docId/drive", authenticateToken, driveWriteBackStatusController);
route.post("/session/:sessionId/redlines/:docId/drive", authenticateToken, applyDriveWriteBackController);
route.post("/session/:sessionId/write-backs/:id/undo", authenticateToken, undoDriveWriteBackController);
route.post("/session/:sessionId/actions/:actionId/approve", authenticateToken, approveExternalActionController);
route.post("/session/:sessionId/actions/:actionId/reject", authenticateToken, rejectExternalActionController);
route.get("/health", (_req, res) => {
  res.json({ message: "analysis PAC api ok" });
});

export default route;
