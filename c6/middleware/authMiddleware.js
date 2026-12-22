import jwt from "jsonwebtoken";
import Barber from "../models/Barber.js";

export const createProtect = ({BarberModel=Barber,secret=()=>process.env.JWT_SECRET}={}) => async (req, res, next) => {
  res.set?.({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    try {
      token = req.headers.authorization.split(" ")[1];
      const decoded = jwt.verify(token, secret(),{algorithms:['HS256']});

      req.user = await BarberModel.findById(decoded.id).select("-password");
      if(!req.user||req.user.accountDeletedAt||(decoded.sv||0)!==(req.user.sessionVersion||0))return res.status(401).json({code:'SESSION_INVALID',message:'Please sign in again.'});

      return next();
    } catch (error) {
      return res.status(401).json({ message: "Not authorized, token failed" });
    }
  }

  return res.status(401).json({ message: "Not authorized, no token" });
};
export const protect=createProtect();
