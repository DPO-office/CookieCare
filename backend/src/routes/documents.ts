import { Router } from "express";
import { authenticateToken } from "../middleware/auth.js";
import * as docController from "../controllers/documents.js";
import multer from "multer";
import { importFromConnector } from "../controllers/documentImport.js";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

router.get("/", authenticateToken, docController.getDocuments);
router.get("/:id/raw", authenticateToken, docController.getRawDocument);
router.get("/:id/render-html", authenticateToken, docController.renderDocumentHtml);
router.get("/:id", authenticateToken, docController.getDocumentById);
router.post("/", authenticateToken, docController.createDocument);
router.put("/:id", authenticateToken, docController.updateDocument);
router.delete("/:id", authenticateToken, docController.deleteDocument);

// we are using /upload route to upload the playbook
router.post("/upload", authenticateToken, upload.single("file"), docController.uploadDocument);
// Import files from a connected account (Google Drive, …) as analysis documents.
router.post("/import", authenticateToken, importFromConnector);
router.post("/export", authenticateToken, docController.exportDocument);
router.post("/:id/share", authenticateToken, docController.shareDocument);
router.post("/:id/request-signature", authenticateToken, docController.requestSignature);
router.post("/:id/sign", authenticateToken, docController.signDocument);

// Redlines
router.post("/:id/redline", authenticateToken, docController.createRedline);
router.post("/:id/redline/:redlineId/accept", authenticateToken, docController.acceptRedline);
router.post("/:id/redline/:redlineId/reject", authenticateToken, docController.rejectRedline);

export default router;

