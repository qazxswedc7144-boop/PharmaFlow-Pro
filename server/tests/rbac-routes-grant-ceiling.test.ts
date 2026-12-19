import express from "express";
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from "vitest";
const state=vi.hoisted(()=>({
 actor:{userId:"actor-1",username:"admin",role:"TENANT_ADMIN",tenantId:"tenant-1",branchId:"branch-1",permissions:["users.roles.manage","users.permissions.override","sales.invoice.view"]},
 roles:[
  {id:"custom-target",tenantId:"tenant-1",name:"CUSTOM_TARGET",isSystemRole:false,permissions:["sales.invoice.view"]},
  {id:"custom-source",tenantId:"tenant-1",name:"CUSTOM_SOURCE",isSystemRole:false,permissions:["sales.invoice.view","sales.invoice.delete"]},
  {id:"system-owner",tenantId:"tenant-1",name:"OWNER",isSystemRole:true,permissions:["sales.invoice.delete"]}
 ],
 dbRole:"USER",accountActive:true,membershipActive:true,activeOwners:["actor-1"] as string[],
 targetRole:"CASHIER",targetPermissions:["sales.invoice.view"],baseTargetPermissions:["sales.invoice.view","sales.invoice.delete"],
 overrides:[] as Array<{permissionKey:string;effect:string}>,failAudit:false,auditLogs:[] as any[],
 commits:0,effectiveCalls:[] as any[],transactionOptions:[] as any[]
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
 $transaction:async(cb:(tx:any)=>Promise<any>,options?:any)=>{const data={roles:structuredClone(state.roles),targetPermissions:new Set(state.targetPermissions),overrides:state.overrides.map((item)=>({...item})),auditLogs:[...state.auditLogs]};
 state.transactionOptions.push(options);
 const tx={data,$queryRawUnsafe:async()=>[],user:{findFirst:async({where}:any)=>({id:where.id}),findUnique:async({where}:any)=>({id:where.id,role:state.dbRole,isActive:state.accountActive})},
 tenantUser:{findUnique:async()=>({role:state.targetRole,isActive:state.membershipActive}),findMany:async()=>state.activeOwners.map((userId)=>({userId}))},
 branchUser:{findFirst:async()=>({branchId:"branch-1"})},
 userPermissionOverride:{deleteMany:async()=>{data.targetPermissions=new Set(state.baseTargetPermissions);data.overrides=[];return{count:1};}},
 auditLog:{create:async({data:entry}:any)=>{if(state.failAudit)throw new Error("AUDIT_WRITE_FAILED");data.auditLogs.push(entry);return{id:"audit-tx"};}}};
 const result=await cb(tx);state.roles=data.roles;state.targetPermissions=[...data.targetPermissions];state.overrides=data.overrides;state.auditLogs=data.auditLogs;state.commits++;return result;}
}}));
vi.mock("../services/rbac/permission.service.js",()=>({PermissionService:{
 getTenantPermissions:()=>[{key:"sales.invoice.view"},{key:"sales.invoice.create"},{key:"sales.invoice.delete"},{key:"accounting.periods.manage"},{key:"users.permissions.override"},{key:"users.roles.manage"}],
 getSystemRolePermissions:(name:string)=>name==="TENANT_ADMIN"?["sales.invoice.delete"]:[],
 invalidateUserCache:spies.invalidateUser,invalidateTenantCache:spies.invalidateTenant
}}));
vi.mock("../services/rbac/role.service.js",()=>({RoleService:{
 getUserPermissionOverrides:async(_t:string,userId:string,tx?:any)=>(tx?.data.overrides||state.overrides).map((item:any)=>({...item})),
 getRoleById:async(id:string,_t:string,tx?:any)=>(tx?.data.roles||state.roles).find((r:any)=>r.id===id)||null,
 createRole:async(t:string,input:any,tx:any)=>{const r={id:"created",tenantId:t,name:input.name,isSystemRole:false,permissions:[...input.permissions]};tx.data.roles.push(r);return r;},
 updateRole:async(_t:string,id:string,input:any,tx:any)=>{const r=tx.data.roles.find((x:any)=>x.id===id);Object.assign(r,input,{permissions:input.permissions===undefined?r.permissions:[...input.permissions]});return r;},
 duplicateRole:async(t:string,id:string,name:string,tx:any)=>{const src=tx.data.roles.find((x:any)=>x.id===id);const r={id:"duplicate",tenantId:t,name,isSystemRole:false,permissions:[...src.permissions]};tx.data.roles.push(r);return r;},
 setUserPermissionOverride:async(_t:string,_id:string,key:string,effect:string,tx:any)=>{if(effect==="ALLOW")tx.data.targetPermissions.add(key);else tx.data.targetPermissions.delete(key);tx.data.overrides=[...tx.data.overrides.filter((item:any)=>item.permissionKey!==key),{permissionKey:key,effect}];},
 removeUserPermissionOverride:async(_t:string,_id:string,key:string,tx:any)=>{if(state.baseTargetPermissions.includes(key))tx.data.targetPermissions.add(key);else tx.data.targetPermissions.delete(key);tx.data.overrides=tx.data.overrides.filter((item:any)=>item.permissionKey!==key);}
}}));
vi.mock("../services/rbac/authorization.service.js",()=>({AuthorizationService:{
 can:async()=>true,
 getUserEffectivePermissions:async(_t:string,_id:string,_role:any,branch:any,options:any)=>{state.effectiveCalls.push({branch,options});return new Set(options.tx.data.targetPermissions);}
}}));
vi.mock("../services/rbac/grant-ceiling.service.js",()=>({GrantCeilingError,GrantCeilingService:{
 assertActorCanGrantPermissions:async(actor:any,_t:string,permissions:string[])=>{const missing=permissions.filter(p=>!actor.permissions.includes(p));if(missing.length)throw new GrantCeilingError(403,"GRANT_CEILING_EXCEEDED","Grant ceiling denied",missing);},
 assertActorCanManageTarget:async(actor:any,id:string,role:string)=>{if(actor.userId===id)throw new GrantCeilingError(403,"SELF_ESCALATION_FORBIDDEN","Grant ceiling denied",[]);if(role==="OWNER"&&!["OWNER","PLATFORM_OWNER"].includes(actor.role))throw new GrantCeilingError(403,"ROLE_HIERARCHY_FORBIDDEN","Grant ceiling denied",[]);},
 isOwnerSelfOperationalPermissionAllowed:(key:string)=>["sales.invoice.view","sales.invoice.create","sales.invoice.update"].includes(key),
 assertActorCanManageSelfOperationalPermissions:async(_actor:any,_tenantId:string,keys:string[],tx:any,allowRecoveryKeys=false)=>{
  const user=await tx.user.findUnique({where:{id:state.actor.userId}});
  const membership=await tx.tenantUser.findUnique({where:{tenantId_userId:{tenantId:"tenant-1",userId:state.actor.userId}}});
  if(!user?.isActive||!membership?.isActive||(String(user.role).toUpperCase()!=="PLATFORM_OWNER"&&String(membership.role).toUpperCase()!=="OWNER"))
   throw new GrantCeilingError(403,"SELF_ESCALATION_FORBIDDEN","Grant ceiling denied",[]);
  const allowed=new Set(["sales.invoice.view","sales.invoice.create","sales.invoice.update"]);
  if(allowRecoveryKeys){allowed.add("users.permissions.override");allowed.add("users.roles.manage");}
  const invalid=keys.filter((key)=>!allowed.has(key)||key==="*"||key.startsWith("platform."));
  if(invalid.length)throw new GrantCeilingError(403,"SELF_PERMISSION_KEY_FORBIDDEN","Self permission key denied",invalid);
  await tx.$queryRawUnsafe("SELECT tenant lock");
 },
 assertLastActiveOwnerRecoveryPermissions:async(_tenantId:string,_targetId:string,after:Set<string>)=>{
  if(String(state.targetRole).toUpperCase()==="OWNER"&&state.activeOwners.length<=1&&
    (!after.has("users.permissions.override")||!after.has("users.roles.manage")))
   throw new GrantCeilingError(409,"LAST_ACTIVE_OWNER_PROTECTED","Last owner recovery permissions protected",[]);
 },
 assertNoPrivilegeGainAboveActor:async(actor:any,_id:string,_t:string,before:Set<string>,after:Set<string>)=>{const missing=[...after].filter(p=>!before.has(p)&&!actor.permissions.includes(p));if(missing.length)throw new GrantCeilingError(403,"GRANT_CEILING_EXCEEDED","Grant ceiling denied",missing);}
}}));
vi.mock("../services/rbac/rbac-audit.helper.js",()=>({recordRbacAuditLog:async(input:any,tx?:any)=>{if(tx)await tx.auditLog.create({data:input});else spies.audit(input);}}));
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
state.dbRole="USER";state.accountActive=true;state.membershipActive=true;state.activeOwners=["actor-1"];state.targetRole="CASHIER";state.targetPermissions=["sales.invoice.view"];state.baseTargetPermissions=["sales.invoice.view","sales.invoice.delete"];state.overrides=[];state.failAudit=false;state.auditLogs=[];state.commits=0;state.effectiveCalls=[];state.transactionOptions=[];vi.clearAllMocks();});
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
 it("allows OWNER self ALLOW and DENY for explicitly allowlisted operational permissions with transactional audit",async()=>{
  state.actor={...state.actor,role:"OWNER"};state.targetRole="OWNER";state.targetPermissions=["users.permissions.override","users.roles.manage"];
  state.baseTargetPermissions=[...state.targetPermissions];state.actor.permissions=[...state.targetPermissions];
  const allow=await call("POST","/users/actor-1/overrides",{permissionKey:"sales.invoice.create",effect:"ALLOW"});
  expect(allow.status).toBe(200);expect(state.targetPermissions).toContain("sales.invoice.create");expect(state.auditLogs).toHaveLength(1);
  state.targetPermissions.push("sales.invoice.view");state.baseTargetPermissions.push("sales.invoice.view");
  const deny=await call("POST","/users/actor-1/overrides",{permissionKey:"sales.invoice.view",effect:"DENY"});
  expect(deny.status).toBe(200);expect(state.targetPermissions).not.toContain("sales.invoice.view");expect(state.auditLogs).toHaveLength(2);
  expect(state.transactionOptions.every((value:any)=>value?.isolationLevel==="Serializable")).toBe(true);
 });
 it.each(["TENANT_ADMIN","CASHIER","PHARMACIST"])("denies %s from self ALLOW, DENY, and restore-defaults",async(role)=>{
  state.actor={...state.actor,role};state.targetRole=role;state.overrides=[{permissionKey:"sales.invoice.view",effect:"ALLOW"}];
  const allow=await call("POST","/users/actor-1/overrides",{permissionKey:"sales.invoice.create",effect:"ALLOW"});
  const deny=await call("POST","/users/actor-1/overrides",{permissionKey:"sales.invoice.view",effect:"DENY"});
  const restore=await call("POST","/users/actor-1/restore-defaults");
  for(const response of [allow,deny,restore]){expect(response.status).toBe(403);expect((await response.json()).code).toBe("SELF_ESCALATION_FORBIDDEN");}
  expect(state.commits).toBe(0);
 });
 it.each(["*","platform.dashboard.view","not.in.catalog"])("rejects wildcard, platform, and unknown self permission %s",async(permissionKey)=>{
  state.actor={...state.actor,role:"OWNER"};state.targetRole="OWNER";
  const response=await call("POST","/users/actor-1/overrides",{permissionKey,effect:"ALLOW"});
  expect([400,403]).toContain(response.status);expect(state.commits).toBe(0);
 });
 it("rejects sensitive accounting administration keys outside the self allowlist",async()=>{
  state.actor={...state.actor,role:"OWNER"};state.targetRole="OWNER";
  const response=await call("POST","/users/actor-1/overrides",{permissionKey:"accounting.periods.manage",effect:"ALLOW"});
  expect(response.status).toBe(403);expect((await response.json()).code).toBe("SELF_PERMISSION_KEY_FORBIDDEN");expect(state.commits).toBe(0);
 });
 it("restores operational defaults for OWNER self and writes audit within the transaction",async()=>{
  state.actor={...state.actor,role:"OWNER"};state.targetRole="OWNER";
  state.baseTargetPermissions=["sales.invoice.view","users.permissions.override","users.roles.manage"];
  state.targetPermissions=["users.permissions.override","users.roles.manage"];
  state.overrides=[{permissionKey:"sales.invoice.view",effect:"DENY"}];
  const response=await call("POST","/users/actor-1/restore-defaults");
  expect(response.status).toBe(200);expect(state.targetPermissions).toContain("sales.invoice.view");expect(state.auditLogs).toHaveLength(1);
 });
 it("blocks restore-defaults when the last OWNER would lose a recovery permission",async()=>{
  state.actor={...state.actor,role:"OWNER"};state.targetRole="OWNER";
  state.baseTargetPermissions=["sales.invoice.view","users.roles.manage"];
  state.targetPermissions=["sales.invoice.view","users.permissions.override","users.roles.manage"];
  state.overrides=[{permissionKey:"users.permissions.override",effect:"ALLOW"}];
  const response=await call("POST","/users/actor-1/restore-defaults");
  expect(response.status).toBe(409);expect((await response.json()).code).toBe("LAST_ACTIVE_OWNER_PROTECTED");expect(state.commits).toBe(0);
 });
 it("rolls back a self permission change when transactional AuditLog insert fails",async()=>{
  state.actor={...state.actor,role:"OWNER"};state.targetRole="OWNER";
  state.targetPermissions=["users.permissions.override","users.roles.manage"];state.baseTargetPermissions=[...state.targetPermissions];state.failAudit=true;
  const response=await call("POST","/users/actor-1/overrides",{permissionKey:"sales.invoice.create",effect:"ALLOW"});
  expect(response.status).toBe(500);expect(state.targetPermissions).not.toContain("sales.invoice.create");expect(state.commits).toBe(0);
 });

});
