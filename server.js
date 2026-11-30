import "dotenv/config";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import app from "./src/app.js";
import { Admin } from "./src/models.js";
import { startWorker } from "./src/services/worker.js";

for (const k of ["MONGO_URI", "JWT_SECRET"])
  if (!process.env[k]) {
    console.error(`Missing ${k} in .env`);
    process.exit(1);
  }
if (process.env.JWT_SECRET.length < 32) {
  console.error("JWT_SECRET must be at least 32 characters");
  process.exit(1);
}
try {
  console.log("Connecting to MongoDB Atlas...");

  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 15000,
    connectTimeoutMS: 15000,
  });

  console.log("MongoDB connected successfully!");
} catch (error) {
  console.error("MongoDB connection failed:", error.message);
  process.exit(1);
}
await Promise.all([Admin.init()]);

if (!(await Admin.countDocuments())) {
  const { ADMIN_EMAIL: e, ADMIN_PASSWORD: p, ADMIN_NAME: n } = process.env;
  if (e && p && p.length >= 10) {
    await Admin.create({
      name: n || "Administrator",
      email: e,
      passwordHash: await bcrypt.hash(p, 12),
      role: "admin",
    });
    console.log("First admin created:", e);
  } else
    console.warn(
      "No admin exists. Set ADMIN_EMAIL and ADMIN_PASSWORD (10+ characters) in .env and restart.",
    );
}

const port = +process.env.PORT || 5000;
app.listen(port, () => console.log(`API listening on :${port}`));
if (process.env.RUN_WORKER !== "false") startWorker();
