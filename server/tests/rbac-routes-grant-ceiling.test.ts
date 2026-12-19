import express from "express";
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({
 actor:{userId:"actor-1",username:"admin",role:"TENANT_ADMIN",tenantId:"tenant-1",branchId:"branch-1",permissions:["users.roles.manage","users.permissions.override","sales.invoice.view"]},
 roles:[
  {id:"custom-target",tenantId:"tenant-1",name:"CUSTOM_TARGET",isSystemRole:false,permissions:["sales.invoice.view"]},
  {id:"custom-source",tenantId:"tenant-1",name:"CUSTOM_SOURCE",isSystemRole:false,permissions:["sales.invoice.view","sales.invoice.delete"]},
  {id:"system-owner",tenantId:"tenant-1",name:"OWNER",isSystemRole:true,permissions:["sales.invoice.delete"]}
 ],
 targetRole:"CASHIER",targetPermissions:["sales.invoice.view"],baseTargetPermissions:["sales.invoice.view","sales.invoice.delete"],commits:0,effectiveCalls:[] as any[]
}));
const spies=vi.hoisted(()=>({invalidateUser:vi.fn(),invalidateTenant:vi.fn(),audit:vi.fn()}));
const { GrantCeilingError } = vi.hoisted(() => {
 class GrantCeilingError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly missingPermissions?: string[];
  constructor(statusCode: number, code: string, message: string, missingPermissions?: string[]) {
   super(message);
   this.name = "GrantCeilingError";
   this.statusCode = statusCode;
   this.code = code;
   this.missingPermissions = missingPermissions;
  }
 }
 return { GrantCeilingError };
});
vi.mock("../middleware/auth.middleware.js",()=>({authenticateToken:(req:any,_res:any,next:()=>void)=>{req.user={...state.actor};next();}}));
vi.mock("../middleware/tenant.middleware.js",()=>({tenantContextMiddleware:(req:any,_res:any,next:()=>void)=>{req.tenantId=state.actor.tenantId;next();}}));
vi.mock("../middleware/permission.middleware.js",()=>({requirePermission:()=> (_req:any,_res:any,next:()=>void)=>next()}));
vi.mock("../database/prisma.js",()=>({prisma:{
 isConnected:()=>true,
 user:{findFirst:async({where}:any)=>({id:where.id})},
 $transaction:async(cb:(tx:any)=>Promise<any>)=>{const data={roles:structuredClone(state.roles),targetPermissions:new Set(state.targetPermissions)};
 const tx={data,user:{findFirst:async({where}:any)=>({id:where.id})},tenantUser:{findUnique:async()=>({role:state.targetRole,isActive:true})},
 userPermissionOverride:{deleteMany:async()=>{data.targetPermissions=new Set(state.baseTargetPermissions);return{count:1};}}};
 const result=await cb(tx);state.roles=data.roles;state.targetPermissions=[...data.targetPermissions];state.commits++;return result;}
}}));
vi.mock("../services/rbac/permission.service.js",()=>({PermissionService:{
 getTenantPermissions:()=>[{key:"sales.invoice.view"},{key:"sales.invoice.delete"}],
 getSystemRolePermissions:(name:string)=>name==="TENANT_ADMIN"?["sales.invoice.delete"]:[],
 invalidateUserCache:spies.invalidateUser,invalidateTenantCache:spies.invalidateTenant
}}));
vi.mock("../services/rbac/role.service.js",()=>({RoleService:{
 getRoleById:async(id:string,_t:string,tx?:any)=>(tx?.data.roles||state.roles).find((r:any)=>r.id===id)||null,
 createRole:async(t:string,input:any,tx:any)=>{const r={id:"created",tenantId:t,name:input.name,isSystemRole:false,permissions:[...input.permissions]};tx.data.roles.push(r);return r;},
 updateRole:async(_t:string,id:string,input:any,tx:any)=>{const r=tx.data.roles.find((x:any)=>x.id===id);Object.assign(r,input,{permissions:input.permissions===undefined?r.permissions:[...input.permissions]});return r;},
 duplicateRole:async(t:string,id:string,name:string,tx:any)=>{const src=tx.data.roles.find((x:any)=>x.id===id);const r={id:"duplicate",tenantId:t,name,isSystemRole:false,permissions:[...src.permissions]};tx.data.roles.push(r);return r;},
 setUserPermissionOverride:async(_t:string,_id:string,key:string,effect:string,tx:any)=>{if(effect==="ALLOW")tx.data.targetPermissions.add(key);else tx.data.targetPermissions.delete(key);},
 removeUserPermissionOverride:async(_t:string,_id:string,key:string,tx:any)=>{if(state.baseTargetPermissions.includes(key))tx.data.targetPermissions.add(key);else tx.data.targetPermissions.delete(key);}
}}));
vi.mock("../services/rbac/authorization.service.js",()=>({AuthorizationService:{
 getUserEffectivePermissions:async(_t:string,_id:string,_role:any,branch:any,options:any)=>{state.effectiveCalls.push({branch,options});return new Set(options.tx.data.targetPermissions);}
}}));
vi.mock("../services/rbac/grant-ceiling.service.js",()=>({GrantCeilingError,GrantCeilingService:{
 assertActorCanGrantPermissions:async(actor:any,_t:string,permissions:string[])=>{const missing=permissions.filter(p=>!actor.permissions.includes(p));if(missing.length)throw new GrantCeilingError(403,"GRANT_CEILING_EXCEEDED","Grant ceiling denied",missing);},
 assertActorCanManageTarget:async(actor:any,id:string,role:string)=>{if(actor.userId===id)throw new GrantCeilingError(403,"SELF_ESCALATION_FORBIDDEN","Grant ceiling denied",[]);if(role==="OWNER"&&!["OWNER","PLATFORM_OWNER"].includes(actor.role))throw new GrantCeilingError(403,"ROLE_HIERARCHY_FORBIDDEN","Grant ceiling denied",[]);},
 assertNoPrivilegeGainAboveActor:async(actor:any,_id:string,_t:string,before:Set<string>,after:Set<string>)=>{const missing=[...after].filter(p=>!before.has(p)&&!actor.permissions.includes(p));if(missing.length)throw new GrantCeilingError(403,"GRANT_CEILING_EXCEEDED","Grant ceiling denied",missing);}
}}));
vi.mock("../services/rbac/rbac-audit.helper.js",()=>({recordRbacAuditLog:spies.audit}));
import rbacRouter from "../routes/rbac.routes.js";
const app=express();app.use(express.json());app.use("/api/rbac",rbacRouter);
let server:ReturnType<typeof app.listen>,base="";
async function call(method:string,path:string,body?:any){return fetch(base+path,{method,headers:{"content-type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});}
beforeAll(async()=>{server=app.listen(0);await new Promise<void>(r=>server.once("listening",r));const a=server.address();if(!a||typeof a==="string")throw Error("No test port");base=`http://127.0.0.1:${a.port}/api/rbac`;});
afterAll(async()=>new Promise<void>(r=>server.close(()=>r())));
beforeEach(()=>{state.actor={userId:"actor-1",username:"admin",role:"TENANT_ADMIN",tenantId:"tenant-1",branchId:"branch-1",permissions:["users.roles.manage","users.permissions.override","sales.invoice.view"]};state.roles=[
{id:"custom-target",tenantId:"tenant-1",name:"CUSTOM_TARGET",isSystemRole:false,permissions:["sales.invoice.view"]},
{id:"custom-source",tenantId:"tenant-1",name:"CUSTOM_SOURCE",isSystemRole:false,permissions:["sales.invoice.view","sales.invoice.delete"]},
{id:"system-owner",tenantId:"tenant-1",name:"OWNER",isSystemRole:true,permissions:["sales.invoice.delete"]}];
state.targetRole="CASHIER";state.targetPermissions=["sales.invoice.view"];state.baseTargetPermissions=["sales.invoice.view","sales.invoice.delete"];state.commits=0;state.effectiveCalls=[];vi.clearAllMocks();});
describe("RBAC grant ceiling routes",()=>{
 it.each([
 ["POST","/roles",{name:"UNSAFE",permissions:["sales.invoice.delete"]}],
 ["PUT","/roles/custom-target",{permissions:["sales.invoice.delete"]}],
 ["PUT","/matrix/custom-target",{permissions:["sales.invoice.delete"]}]
 ])("blocks unauthorized grants: %s %s",async(method,path,body)=>{const r=await call(method,path,body);expect(r.status).toBe(403);expect((await r.json()).code).toBe("GRANT_CEILING_EXCEEDED");expect(state.commits).toBe(0);});
 it.each([
 ["/roles/custom-source/duplicate",{name:"COPY"}],
 ["/roles/custom-target/copy-from",{sourceRoleId:"custom-source"}],
 ["/roles/custom-target/restore-defaults",{templateRoleName:"TENANT_ADMIN"}]
 ])("blocks role permission inheritance: %s",async(path,body)=>{const r=await call("POST",path,body);expect(r.status).toBe(403);expect((await r.json()).code).toBe("GRANT_CEILING_EXCEEDED");expect(state.commits).toBe(0);});
 it.each([
 ["POST","/users/actor-1/overrides",{permissionKey:"sales.invoice.view",effect:"ALLOW"}],
 ["DELETE","/users/actor-1/overrides/sales.invoice.view",undefined],
 ["POST","/users/actor-1/restore-defaults",undefined]
 ])("blocks self-targeting: %s %s",async(method,path,body)=>{const r=await call(method,path,body);expect(r.status).toBe(403);expect((await r.json()).code).toBe("SELF_ESCALATION_FORBIDDEN");expect(state.commits).toBe(0);});
 it("rolls back DENY removal that restores an unauthorized permission",async()=>{const r=await call("DELETE","/users/target-user/overrides/sales.invoice.delete");expect(r.status).toBe(403);expect((await r.json()).code).toBe("GRANT_CEILING_EXCEEDED");expect(state.targetPermissions).toEqual(["sales.invoice.view"]);expect(state.commits).toBe(0);expect(state.effectiveCalls).toHaveLength(2);expect(state.effectiveCalls.every(x=>x.options.bypassCache===true&&x.options.tx)).toBe(true);});
 it("rolls back restore-defaults that restores an unauthorized permission",async()=>{const r=await call("POST","/users/target-user/restore-defaults");expect(r.status).toBe(403);expect((await r.json()).code).toBe("GRANT_CEILING_EXCEEDED");expect(state.targetPermissions).toEqual(["sales.invoice.view"]);expect(state.commits).toBe(0);});
 it("blocks TENANT_ADMIN from managing OWNER overrides",async()=>{state.targetRole="OWNER";const r=await call("POST","/users/target-user/overrides",{permissionKey:"sales.invoice.view",effect:"DENY"});expect(r.status).toBe(403);expect((await r.json()).code).toBe("ROLE_HIERARCHY_FORBIDDEN");expect(state.commits).toBe(0);});
});
