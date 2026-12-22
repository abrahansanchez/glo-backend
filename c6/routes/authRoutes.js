import express from "express";
import { registerBarber, loginBarber } from "../controllers/authController.js";

const router = express.Router();
router.use((_req,res,next)=>{res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});next();});

// Register new barber
router.post("/register", registerBarber);

// Login barber
router.post("/login", loginBarber);

export default router;
