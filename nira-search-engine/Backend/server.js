import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import searchRoutes from "./routes/searchRoutes.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    message: "Nira Search Engine API is running!"
  });
});

app.use("/api/search", searchRoutes);

app.listen(PORT, () => {
  console.log(`Nira server running on port ${PORT}`);
});