import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import Barber from "../models/Barber.js";
import {mobileErrorBody} from '../services/mobileErrors.js';

// REGISTER BARBER
export const createRegisterBarber = ({businessId}={}) => async (req, res) => {
  try {
    const { name, email, phone, password } = req.body;
    if(typeof name!=='string'||!name.trim()||name.length>120||typeof email!=='string'||email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||typeof password!=='string'||!password||Buffer.byteLength(password)>72)return res.status(400).json(mobileErrorBody('INVALID_ACCOUNT_DETAILS',req.get?.('Accept-Language')));

    // Check if barber already exists
    const existing = await Barber.findOne({ email });
    if (existing) {
      return res.status(400).json(mobileErrorBody('ACCOUNT_EXISTS',req.get?.('Accept-Language')));
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create new barber
    const barber = new Barber({
      ...(businessId?{_id:businessId}:{}),
      name,
      staffOnlyAccount:req.body.entryMode==='staff',
      email,
      phone,
      password: hashedPassword,
    });

    await barber.save();

    res.status(201).json({ message: "Barber registered successfully" });
  } catch (error) {
    console.error('AUTH_REGISTRATION_FAILED');
    res.status(500).json(mobileErrorBody('AUTH_REGISTRATION_FAILED',req.get?.('Accept-Language')));
  }
};
export const registerBarber=createRegisterBarber();

// LOGIN BARBER
export const loginBarber = async (req, res) => {
  try {
    const { email, password } = req.body;

    // Find barber
    const barber = await Barber.findOne({ email });
    if (!barber) {
      return res.status(400).json(mobileErrorBody('AUTH_INVALID_CREDENTIALS',req.get?.('Accept-Language')));
    }

    // Compare password
    const isMatch = barber.passwordLoginEnabled!==false&&!barber.accountDeletedAt&&typeof password==='string'&&password.length<=256&&await bcrypt.compare(password, barber.password);
    if (!isMatch) {
      return res.status(400).json(mobileErrorBody('AUTH_INVALID_CREDENTIALS',req.get?.('Accept-Language')));
    }

    // Create JWT
    const token = jwt.sign(
      { id: barber._id,sv:barber.sessionVersion||0 },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({
      message: "Login successful",
      token,
      barber: {
        id: barber._id,
        staffOnlyAccount:barber.staffOnlyAccount===true,
        workspaceDiscoveryPath:'/api/booking/v1/workspaces',
        name: barber.name,
        email: barber.email,
        phone: barber.phone,
        aiMode: barber.aiMode,
        twilioNumber: barber.twilioNumber,
      },
    });
  } catch (error) {
    console.error('AUTH_LOGIN_FAILED');
    res.status(500).json(mobileErrorBody('AUTH_LOGIN_FAILED',req.get?.('Accept-Language')));
  }
};
