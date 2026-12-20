import express from "express";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => {
  const state = { actorId:"actor-1", actorGlobalRole:"CASHIER", actorTenantRole:"CASHIER", actorActive:true,
    targetId:"target-1", targetGlobalRole:"CASHIER", targetTenantRole:"OWNER", targetActive:true,
    targetHash:"", updatedHash:"", transactionOptions:[] as any[], permissionAllowed:true };
  const tx = {
    user: {
      findFirst: vi.fn(async()=>({id:state.targetId,username:"target",role:state.targetGlobalRole,passwordHash:state.targetHash,
        _count:{tenantUsers:1},tenantUsers:[{role:state.targetTenantRole,isActive:state.targetActive}]})),
      findUnique: vi.fn(async()=>({role:state.actorGlobalRole,isActive:state.actorActive})),
      update: vi.fn(async({data}:any)=>{state.updatedHash=data.passwordHash;return{id:state.targetId};})
    },
    tenantUser:{findFirst:vi.fn(async()=>({role:state.actorTenantRole,isActive:true}))},
    refreshToken:{updateMany:vi.fn(async()=>({count:0}))},session:{deleteMany:vi.fn(async()=>({count:0}))}
  };
  return {state,tx};
});
vi.mock("../middleware/auth.middleware.js",()=>({authenticateToken:(req:any,_res:any,next:()=>void)=>{req.user={userId:db.state.actorId,username:"actor",role:db.state.actorTenantRole,tenantId:"tenant-1",branchId:"branch-1"};next();}}));
vi.mock("../middleware/tenant.middleware.js",()=>({tenantContextMiddleware:(req:any,_res:any,next:()=>void)=>{req.tenantId="tenant-1";next();}}));
vi.mock("../middleware/permission.middleware.js",()=>({requirePermission:()=> (_req:any,_res:any,next:()=>void)=>next()}));
vi.mock("../database/prisma.js",()=>({prisma:{isConnected:()=>true,user:{},$transaction:async(cb:(tx:any)=>Promise<any>,options?:any)=>{db.state.transactionOptions.push(options);return cb(db.tx);}}}));
vi.mock("../services/rbac/authorization.service.js",()=>({AuthorizationService:{can:async()=>db.state.permissionAllowed}}));
vi.mock("../services/rbac/role.service.js",()=>({RoleService:{}}));
vi.mock("../services/rbac/permission.service.js",()=>({PermissionService:{invalidateUserCache:vi.fn(),getTenantPermissions:()=>[]}}));
vi.mock("../modules/saas/saas.service.js",()=>({SaasService:{}}));
vi.mock("../services/rbac/rbac-audit.helper.js",()=>({recordRbacAuditLog:vi.fn()}));
import organizationRouter from "../routes/organization.routes.js";
describe("PUT /api/organization/users/:id/password — Wave 2A",()=>{
 let server:ReturnType<typeof appListen>|undefined,baseUrl="";
 function appListen(){const app=express();app.use(express.json());app.use("/api/organization",organizationRouter);return app.listen(0);}
 beforeEach(async()=>{vi.clearAllMocks();Object.assign(db.state,{actorId:"actor-1",actorGlobalRole:"CASHIER",actorTenantRole:"CASHIER",actorActive:true,targetId:"target-1",targetGlobalRole:"CASHIER",targetTenantRole:"OWNER",targetActive:true,targetHash:"",updatedHash:"",transactionOptions:[],permissionAllowed:true});server=appListen();await new Promise<void>(r=>server!.once("listening",r));const a=server!.address();if(!a||typeof a==="string")throw Error("No test port");baseUrl=`http://127.0.0.1:${a.port}`;});
 afterEach(async()=>{if(server){await new Promise<void>((r,j)=>server!.close(e=>e?j(e):r()));server=undefined;}});
 it.each(["OWNER","TENANT_ADMIN"])("rejects a CASHIER with users.update from resetting %s password",async targetRole=>{db.state.permissionAllowed=true;db.state.targetTenantRole=targetRole;const r=await fetch(`${baseUrl}/api/organization/users/${db.state.targetId}/password`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({newPassword:"New-Password-2026!"})});const body=await r.json();expect(r.status).toBe(403);expect(body).toMatchObject({success:false,code:"ROLE_HIERARCHY_FORBIDDEN"});expect(body.code).not.toBe("PERMISSION_DENIED");expect(db.state.updatedHash).toBe("");expect(db.tx.user.update).not.toHaveBeenCalled();expect(db.state.transactionOptions).toContainEqual({isolationLevel:"Serializable"});});
  it("rejects a CASHIER with users.update from resetting an ADMIN password",async()=>{db.state.permissionAllowed=true;db.state.targetGlobalRole="ADMIN";db.state.targetTenantRole="ADMIN";const r=await fetch(`${baseUrl}/api/organization/users/${db.state.targetId}/password`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({newPassword:"New-Password-2026!"})});const body=await r.json();expect(r.status).toBe(403);expect(body).toMatchObject({success:false,code:"ROLE_HIERARCHY_FORBIDDEN"});expect(body.code).not.toBe("PERMISSION_DENIED");expect(db.state.updatedHash).toBe("");expect(db.tx.user.update).not.toHaveBeenCalled();});
 it("allows an OWNER to reset an ADMIN password",async()=>{db.state.actorGlobalRole="OWNER";db.state.actorTenantRole="OWNER";db.state.targetGlobalRole="ADMIN";db.state.targetTenantRole="ADMIN";const previousHash=db.state.targetHash;const r=await fetch(`${baseUrl}/api/organization/users/${db.state.targetId}/password`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({newPassword:"New-Password-2026!"})});expect(r.status).toBe(200);expect(db.state.updatedHash).not.toBe(previousHash);expect(db.state.updatedHash).toMatch(/^\$2[aby]\$/);expect(db.tx.user.update).toHaveBeenCalledTimes(1);});
 it("rejects an ADMIN with users.update from resetting an OWNER password",async()=>{db.state.permissionAllowed=true;db.state.actorGlobalRole="ADMIN";db.state.actorTenantRole="ADMIN";db.state.targetGlobalRole="OWNER";db.state.targetTenantRole="OWNER";const r=await fetch(`${baseUrl}/api/organization/users/${db.state.targetId}/password`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({newPassword:"New-Password-2026!"})});const body=await r.json();expect(r.status).toBe(403);expect(body).toMatchObject({success:false,code:"ROLE_HIERARCHY_FORBIDDEN"});expect(body.code).not.toBe("PERMISSION_DENIED");expect(db.state.updatedHash).toBe("");expect(db.tx.user.update).not.toHaveBeenCalled();});
it.each(["pbkdf2-sha256","bcrypt"])("allows isSelf password change for %s hashes",async format=>{const password="Current-Password-2026!";db.state.actorId=db.state.targetId;db.state.targetTenantRole="CASHIER";if(format==="pbkdf2-sha256"){const salt=crypto.randomBytes(16);const derived=await new Promise<Buffer>((r,j)=>crypto.pbkdf2(password,salt,100000,32,"sha256",(e,v)=>e?j(e):r(v)));db.state.targetHash=`pbkdf2-sha256$100000$${salt.toString("base64")}$${derived.toString("base64")}`;}else db.state.targetHash=await bcrypt.hash(password,4);const r=await fetch(`${baseUrl}/api/organization/users/${db.state.targetId}/password`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({currentPassword:password,newPassword:"New-Password-2026!"})});expect(r.status).toBe(200);expect(db.state.updatedHash).toMatch(/^\$2[aby]\$/);expect(db.tx.user.update).toHaveBeenCalledTimes(1);expect(db.state.transactionOptions).toContainEqual({isolationLevel:"Serializable"});});
});
