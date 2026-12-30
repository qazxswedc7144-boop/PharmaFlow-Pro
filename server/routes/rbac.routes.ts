// server/routes/rbac.routes.ts
import { Router, Response } from "express";
import { authenticateToken, AuthenticatedRequest } from "../middleware/auth.middleware.js";
import { tenantContextMiddleware } from "../middleware/tenant.middleware.js";
import { requirePermission } from "../middleware/permission.middleware.js";
import { PermissionService } from "../services/rbac/permission.service.js";
import { RoleService } from "../services/rbac/role.service.js";
import { AuthorizationService } from "../services/rbac/authorization.service.js";
import { GrantCeilingService, GrantCeilingError } from "../services/rbac/grant-ceiling.service.js";
import { prisma } from "../database/prisma.js";
import { recordRbacAuditLog } from "../services/rbac/rbac-audit.helper.js";
import { resolveAuthenticatedRole } from "../services/auth/tenant-session-role.js";

const router = Router();

async function resolveTenantTargetRole(tenantId: string, userId: string): Promise<string | null | undefined> {
  const [membership, targetUser] = await Promise.all([
    prisma.tenantUser.findFirst({ where: { tenantId, userId, isActive: true }, select: { role: true } }),
    prisma.user.findFirst({ where: { id: userId, isActive: true }, select: { role: true } })
  ]);
  if (!membership || !targetUser) return undefined;
  const activeMembershipCount = await prisma.tenantUser.count({ where: { userId, isActive: true } });
  return resolveAuthenticatedRole(targetUser.role, membership.role, activeMembershipCount);
}

function isTenantPermissionList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.some((key) => typeof key !== "string")) return false;
  if (new Set(value).size !== value.length || value.includes("*")) return false;
  const allowed = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
  return value.every((key) => allowed.has(key));
}


function sendGrantError(error: unknown, res: Response): boolean {
 if (!(error instanceof GrantCeilingError)) return false;
 res.status(error.statusCode).json({success:false,code:error.code,error:error.message,message:error.message,...(error.missingPermissions?{missingPermissions:error.missingPermissions}:{})});
 return true;
}
async function assertCanManageUserOverrides(actor:any, targetUserId:string, tenantId:string):Promise<void>{
 if(actor?.userId===targetUserId)return;
 const allowed=await AuthorizationService.can(actor,"users.permissions.override",{tenantId,branchId:actor?.branchId||null});
 if(!allowed)throw new GrantCeilingError(403,"PERMISSION_DENIED","The actor cannot manage user permission overrides.");
}
async function targetGuard(tx:any, actor:any, id:string, tenantId:string, selfPermissionKeys?:string[], allowRecoveryKeys=false):Promise<string|null>{
 const user=await tx.user.findFirst({
  where:{id,tenantUsers:{some:{tenantId}}},
  select:{id:true,tenantUsers:{where:{tenantId},select:{role:true,isActive:true}}}
 });
 if(!user) throw Object.assign(new Error("المستخدم غير موجود أو غير نشط ضمن المؤسسة"),{statusCode:404});
 const membership=typeof tx.tenantUser?.findUnique === "function"
  ? await tx.tenantUser.findUnique({where:{tenantId_userId:{tenantId,userId:id}},select:{role:true,isActive:true}})
  : user.tenantUsers?.[0];
 if(!membership||membership.isActive!==true) throw Object.assign(new Error("المستخدم غير موجود أو غير نشط ضمن المؤسسة"),{statusCode:404});
 const targetBranch=typeof tx.branchUser?.findFirst === "function"
  ? await tx.branchUser.findFirst({where:{tenantId,userId:id,branch:{tenantId,isActive:true}},orderBy:{isDefault:"desc"},select:{branchId:true}})
  : null;
 if(actor?.userId===id){
  if(!selfPermissionKeys)throw new GrantCeilingError(403,"SELF_ESCALATION_FORBIDDEN","Self role and membership changes remain forbidden.");
  await GrantCeilingService.assertActorCanManageSelfOperationalPermissions(actor,tenantId,selfPermissionKeys,tx,allowRecoveryKeys);
 }else{
  await GrantCeilingService.assertActorCanManageTarget(actor,id,membership.role,tenantId,tx);
 }
 return targetBranch?.branchId||null;
}
async function effectiveInTx(tenantId:string,id:string,branchId:string|null,tx:any):Promise<Set<string>>{
 return AuthorizationService.getUserEffectivePermissions(tenantId,id,null,branchId,{tx,bypassCache:true});
}

function hasReadyDatabase(): boolean {
  return Boolean(prisma.isConnected && prisma.isConnected());
}

function tenantRoleCatalog(roles: any[]) {
  const allowed = new Set(PermissionService.getTenantPermissions().map(({ key }) => key));
  return roles
    .filter(role => String(role.name || "").toUpperCase() !== "PLATFORM_OWNER")
    .map(role => ({
      ...role,
      permissions: (role.permissions || []).filter((key: string) => allowed.has(key))
    }));
}

router.use(authenticateToken);
router.use(tenantContextMiddleware);

/**
 * GET /api/rbac/permissions
 * List all available enterprise permissions
 */
router.get("/permissions", async (_req, res: Response) => {
  try {
    const permissions = PermissionService.getTenantPermissions();
    const byModule = permissions.reduce((groups: Record<string, typeof permissions>, permission) => {
      (groups[permission.module] ||= []).push(permission);
      return groups;
    }, {});
    res.json({
      success: true,
      data: {
        permissions,
        byModule
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/roles
 * List system & tenant-custom roles
 */
router.get("/roles", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const roles = tenantRoleCatalog(await RoleService.getRoles(tenantId));
    res.json({ success: true, data: roles });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/rbac/roles
 * Create custom role
 */
/**
 * GET /api/rbac/roles/compare?roleA=...&roleB=...
 * Compare two roles side-by-side within the active tenant.
 */
router.get("/roles/compare", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const roleAId = typeof req.query.roleA === "string" ? req.query.roleA.trim() : "";
    const roleBId = typeof req.query.roleB === "string" ? req.query.roleB.trim() : "";
    if (!roleAId || !roleBId) {
      res.status(400).json({ success: false, error: "يجب تحديد دورين للمقارنة (roleA و roleB)" });
      return;
    }

    const roles = tenantRoleCatalog(await RoleService.getRoles(tenantId));
    const roleA = roles.find((r) => r.id === roleAId);
    const roleB = roles.find((r) => r.id === roleBId);
    if (!roleA || !roleB) {
      res.status(404).json({ success: false, error: "أحد الدورين المحددين غير موجود ضمن المؤسسة" });
      return;
    }

    const catalog = PermissionService.getTenantPermissions();
    const setA = new Set<string>(roleA.permissions || []);
    const setB = new Set<string>(roleB.permissions || []);

    const inBoth: typeof catalog = [];
    const onlyInA: typeof catalog = [];
    const onlyInB: typeof catalog = [];
    let inNeitherCount = 0;

    for (const perm of catalog) {
      const hasA = setA.has(perm.key);
      const hasB = setB.has(perm.key);
      if (hasA && hasB) inBoth.push(perm);
      else if (hasA) onlyInA.push(perm);
      else if (hasB) onlyInB.push(perm);
      else inNeitherCount += 1;
    }

    res.json({
      success: true,
      data: {
        roleA: { id: roleA.id, name: roleA.name, isSystemRole: roleA.isSystemRole, totalPermissions: setA.size },
        roleB: { id: roleB.id, name: roleB.name, isSystemRole: roleB.isSystemRole, totalPermissions: setB.size },
        inBoth,
        onlyInA,
        onlyInB,
        inNeitherCount
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post("/roles",requirePermission("users.roles.manage"),async(req,res:Response)=>{
 try{const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});
 const{name,description,permissions=[]}=req.body;if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لحفظ الأدوار"});
 if(!isTenantPermissionList(permissions))return res.status(400).json({success:false,error:"تتضمن قائمة الدور صلاحيات غير معتمدة أو خاصة بالمنصة"});if(!name||typeof name!=="string"||!name.trim())return res.status(400).json({success:false,error:"اسم الدور مطلوب"});
 const created=await prisma.$transaction(async(tx:any)=>{await GrantCeilingService.assertActorCanGrantPermissions(a.user as any,t,permissions,a.user?.branchId||null,tx);return RoleService.createRole(t,{name,description,permissions},tx);});
 PermissionService.invalidateTenantCache(t);return res.status(201).json({success:true,message:"تم إنشاء الدور المخصص بنجاح",data:created});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(500).json({success:false,error:e.message});}
});

/**
 * PUT /api/rbac/roles/:id
 * Update custom role
 */
router.put("/roles/:id",requirePermission("users.roles.manage"),async(req,res:Response)=>{
 try{const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});const{id}=req.params,{name,description,permissions}=req.body;
 if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لحفظ الأدوار"});if(permissions!==undefined&&!isTenantPermissionList(permissions))return res.status(400).json({success:false,error:"تتضمن قائمة الدور صلاحيات غير معتمدة أو خاصة بالمنصة"});if(!id)return res.status(400).json({success:false,error:"معرف الدور مطلوب"});
 const updated=await prisma.$transaction(async(tx:any)=>{const old=await RoleService.getRoleById(id,t,tx);if(!old)throw Object.assign(new Error("الدور غير موجود"),{statusCode:404});if(old.isSystemRole)throw new GrantCeilingError(403,"ROLE_HIERARCHY_FORBIDDEN","لا يمكن تعديل دور نظام أعلى من رتبة الفاعل.");await GrantCeilingService.assertActorCanGrantPermissions(a.user as any,t,permissions??old.permissions,a.user?.branchId||null,tx);return RoleService.updateRole(t,id,{name,description,permissions},tx);});
 PermissionService.invalidateTenantCache(t);return res.json({success:true,message:"تم تحديث الدور وصلاحياته بنجاح",data:updated});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||400).json({success:false,error:e.message});}
});

/**
 * POST /api/rbac/roles/:id/duplicate
 * Clone an existing role
 */
router.post("/roles/:id/duplicate",requirePermission("users.roles.manage"),async(req,res:Response)=>{
 try{const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});const{id}=req.params,{name}=req.body;if(!id)return res.status(400).json({success:false,error:"معرف الدور مطلوب"});if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لاستنساخ الأدوار"});if(!name||typeof name!=="string"||!name.trim())return res.status(400).json({success:false,error:"اسم الدور الجديد مطلوب"});
 const copy=await prisma.$transaction(async(tx:any)=>{const src=await RoleService.getRoleById(id,t,tx),keys=new Set(PermissionService.getTenantPermissions().map(({key})=>key));if(!src||src.name.toUpperCase()==="PLATFORM_OWNER"||src.permissions.some((k:string)=>!keys.has(k)))throw Object.assign(new Error("الدور المصدر غير متاح ضمن أدوار المؤسسة"),{statusCode:404});await GrantCeilingService.assertActorCanGrantPermissions(a.user as any,t,src.permissions,a.user?.branchId||null,tx);return RoleService.duplicateRole(t,id,name.trim(),tx);});
 PermissionService.invalidateTenantCache(t);return res.status(201).json({success:true,message:"تم استنساخ الدور بنجاح",data:copy});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||400).json({success:false,error:e.message});}
});

/**
 * DELETE /api/rbac/roles/:id
 * Delete custom role
 */
/**
 * POST /api/rbac/roles/:id/copy-from
 * Copy validated tenant permissions from a source role into a custom role.
 */
router.post("/roles/:id/copy-from",requirePermission("users.roles.manage"),async(req,res:Response)=>{
 try{const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});const{id}=req.params,sourceId=typeof req.body?.sourceRoleId==="string"?req.body.sourceRoleId.trim():"";if(!id||!sourceId)return res.status(400).json({success:false,error:"معرف الدور المستهدف والدور المصدر مطلوبان"});if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لنسخ الصلاحيات"});
 const result=await prisma.$transaction(async(tx:any)=>{const[target,source]=await Promise.all([RoleService.getRoleById(id,t,tx),RoleService.getRoleById(sourceId,t,tx)]);if(!target||target.tenantId!==t)throw Object.assign(new Error("الدور المستهدف غير موجود"),{statusCode:404});if(target.isSystemRole)throw new GrantCeilingError(403,"ROLE_HIERARCHY_FORBIDDEN","لا يمكن تعديل دور نظام أعلى من رتبة الفاعل.");const keys=new Set(PermissionService.getTenantPermissions().map(({key})=>key));if(!source||source.name.toUpperCase()==="PLATFORM_OWNER"||source.permissions.some((k:string)=>!keys.has(k)))throw Object.assign(new Error("الدور المصدر غير متاح ضمن أدوار المؤسسة"),{statusCode:404});const permissions=[...source.permissions];await GrantCeilingService.assertActorCanGrantPermissions(a.user as any,t,permissions,a.user?.branchId||null,tx);const updated=await RoleService.updateRole(t,id,{permissions},tx);return{target,source,permissions,updated};});
 PermissionService.invalidateTenantCache(t);await recordRbacAuditLog({tenantId:t,branchId:a.user?.branchId||null,userId:a.user?.userId||null,action:"UPDATE",entity:"Role",entityId:id,before:{permissionsCount:result.target.permissions.length},after:{copiedFromRoleId:sourceId,copiedFromRoleName:result.source.name,permissionsCount:result.permissions.length},ipAddress:req.ip||null});return res.json({success:true,message:"تم نسخ الصلاحيات بنجاح",data:result.updated});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||400).json({success:false,error:e.message});}
});

/**
 * POST /api/rbac/roles/:id/restore-defaults
 * Restore a custom role's permissions to a standard system template (or clear to empty).
 */
router.post("/roles/:id/restore-defaults",requirePermission("users.roles.manage"),async(req,res:Response)=>{
 try{const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});const{id}=req.params,template=typeof req.body?.templateRoleName==="string"?req.body.templateRoleName.trim().toUpperCase():"";if(!id)return res.status(400).json({success:false,error:"معرف الدور مطلوب"});if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لاستعادة الصلاحيات"});
 const result=await prisma.$transaction(async(tx:any)=>{const target=await RoleService.getRoleById(id,t,tx);if(!target||target.tenantId!==t)throw Object.assign(new Error("الدور غير موجود"),{statusCode:404});if(target.isSystemRole)throw new GrantCeilingError(403,"ROLE_HIERARCHY_FORBIDDEN","لا يمكن تعديل دور نظام أعلى من رتبة الفاعل.");if(template==="PLATFORM_OWNER")throw Object.assign(new Error("لا يمكن استعادة صلاحيات دور المنصة"),{statusCode:400});const keys=new Set(PermissionService.getTenantPermissions().map(({key})=>key));const permissions=template?PermissionService.getSystemRolePermissions(template).filter(k=>keys.has(k)):[];await GrantCeilingService.assertActorCanGrantPermissions(a.user as any,t,permissions,a.user?.branchId||null,tx);const updated=await RoleService.updateRole(t,id,{permissions},tx);return{target,permissions,updated};});
 PermissionService.invalidateTenantCache(t);await recordRbacAuditLog({tenantId:t,branchId:a.user?.branchId||null,userId:a.user?.userId||null,action:"UPDATE",entity:"Role",entityId:id,before:{permissionsCount:result.target.permissions.length},after:{restoredDefaultTemplate:template||"EMPTY",permissionsCount:result.permissions.length},ipAddress:req.ip||null});return res.json({success:true,message:"تمت استعادة الصلاحيات الافتراضية للدور بنجاح",data:result.updated});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||400).json({success:false,error:e.message});}
});

router.delete("/roles/:id", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ success: false, error: "معرف الدور مطلوب" });
      return;
    }
    if (!hasReadyDatabase()) {
      res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحذف الأدوار" });
      return;
    }

    const ok = await RoleService.deleteRole(tenantId, id);
    if (!ok) {
      res.status(404).json({ success: false, error: "الدور غير موجود" });
      return;
    }

    res.json({
      success: true,
      message: "تم حذف الدور المخصص بنجاح"
    });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/matrix
 * Get matrix of all roles and permissions
 */
router.get("/matrix", requirePermission("users.roles.manage"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    if (!tenantId) {
      res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
      return;
    }

    const permissions = PermissionService.getTenantPermissions();
    const roles = tenantRoleCatalog(await RoleService.getRoles(tenantId));

    const matrix: Record<string, Record<string, boolean>> = {};
    for (const role of roles) {
      const roleMap: Record<string, boolean> = {};
      for (const p of permissions) {
        // Display only explicit role grants; wildcard is never treated as a grant.
        roleMap[p.key] = role.permissions.includes(p.key);
      }
      matrix[role.name] = roleMap;
    }

    res.json({
      success: true,
      data: {
        permissions,
        roles: roles.map(r => ({ id: r.id, name: r.name, isSystemRole: r.isSystemRole })),
        matrix
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/rbac/matrix/:roleId
 * Persist the complete permission set for a tenant-owned custom role.
 */
router.put("/matrix/:roleId",requirePermission("users.roles.manage"),async(req,res:Response)=>{
 try{const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});const{roleId}=req.params,{permissions}=req.body;if(!roleId||!isTenantPermissionList(permissions))return res.status(400).json({success:false,error:"تتضمن الصلاحيات مفاتيح غير معتمدة أو صلاحيات خاصة بالمنصة"});if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لحفظ مصفوفة الصلاحيات"});
 const result=await prisma.$transaction(async(tx:any)=>{const old=await RoleService.getRoleById(roleId,t,tx);if(!old)throw Object.assign(new Error("الدور غير موجود"),{statusCode:404});if(old.isSystemRole)throw new GrantCeilingError(403,"ROLE_HIERARCHY_FORBIDDEN","لا يمكن تعديل دور نظام أعلى من رتبة الفاعل.");if(old.tenantId!==t)throw Object.assign(new Error("الدور غير موجود"),{statusCode:404});await GrantCeilingService.assertActorCanGrantPermissions(a.user as any,t,permissions,a.user?.branchId||null,tx);return{old,updated:await RoleService.updateRole(t,roleId,{permissions},tx)};});
 PermissionService.invalidateTenantCache(t);await recordRbacAuditLog({tenantId:t,branchId:a.user?.branchId||null,userId:a.user?.userId||null,action:"UPDATE",entity:"RolePermission",entityId:roleId,before:{permissionsCount:result.old.permissions.length},after:{permissionsCount:permissions.length},ipAddress:req.ip||null});return res.json({success:true,data:result.updated});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||400).json({success:false,error:e.message});}
});

/**
 * POST /api/rbac/users/:id/overrides
 * Set custom permission override
 */
router.post("/users/:id/overrides",async(req,res:Response)=>{
 try{
  const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;
  if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});
  const{id}=req.params,{permissionKey,effect}=req.body;
  if(!id||!permissionKey||!["ALLOW","DENY"].includes(effect))return res.status(400).json({success:false,error:"بيانات الاستثناء غير صالحة"});
  const keys=new Set(PermissionService.getTenantPermissions().map(({key})=>key));
  if(!keys.has(permissionKey)||permissionKey==="*"||permissionKey.startsWith("platform."))return res.status(400).json({success:false,error:"لا يمكن منح استثناء لصلاحية غير معتمدة أو خاصة بالمنصة"});
  if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لحفظ استثناء الصلاحية"});
  await assertCanManageUserOverrides(a.user,id,t);
  const isSelf=a.user?.userId===id;
  const isRecoveryKey=["users.permissions.override","users.roles.manage"].includes(permissionKey);
  await prisma.$transaction(async(tx:any)=>{
   const branch=await targetGuard(tx,a.user,id,t,isSelf?[permissionKey]:undefined,isSelf&&isRecoveryKey);
   const before=await effectiveInTx(t,id,branch,tx);
   if(isSelf&&isRecoveryKey&&effect!=="DENY")throw new GrantCeilingError(403,"SELF_PERMISSION_KEY_FORBIDDEN","Recovery permissions cannot be self-granted through ALLOW/DENY.");
   await RoleService.setUserPermissionOverride(t,id,permissionKey,effect,tx);
   const after=await effectiveInTx(t,id,branch,tx);
   if(isSelf){
    await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(t,id,after,tx);
    if(isRecoveryKey)throw new GrantCeilingError(403,"SELF_PERMISSION_KEY_FORBIDDEN","Recovery permissions are protected from self-editing.");
    await recordRbacAuditLog({tenantId:t,branchId:branch,userId:a.user?.userId||null,action:"UPDATE",entity:"UserPermissionOverride",entityId:`${id}:${permissionKey}`,before:{effectivePermissions:[...before]},after:{effectivePermissions:[...after],permissionKey,effect},ipAddress:req.ip||null},tx);
   }else{
    await GrantCeilingService.assertNoPrivilegeGainAboveActor(a.user as any,id,t,before,after,a.user?.branchId||null,tx);
   }
  },{isolationLevel:"Serializable"});
  PermissionService.invalidateUserCache(t,id);
  if(!isSelf)await recordRbacAuditLog({tenantId:t,branchId:a.user?.branchId||null,userId:a.user?.userId||null,action:"UPDATE",entity:"UserPermissionOverride",entityId:`${id}:${permissionKey}`,after:{targetUserId:id,permissionKey,effect},ipAddress:req.ip||null});
  return res.json({success:true,message:"تم ضبط استثناء الصلاحية بنجاح"});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||500).json({success:false,code:e.code||e.message,error:e.message});}
});

/**
 * DELETE /api/rbac/users/:id/overrides/:permissionKey
 * Remove permission override
 */
router.delete("/users/:id/overrides/:permissionKey",async(req,res:Response)=>{
 try{
  const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;
  if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});
  const{id,permissionKey}=req.params;
  if(!id||!permissionKey)return res.status(400).json({success:false,error:"المعطيات غير مكتملة"});
  const keys=new Set(PermissionService.getTenantPermissions().map(({key})=>key));
  if(!keys.has(permissionKey)||permissionKey==="*"||permissionKey.startsWith("platform."))return res.status(400).json({success:false,error:"لا يمكن حذف استثناء لصلاحية غير معتمدة أو خاصة بالمنصة"});
  if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لحذف استثناء الصلاحية"});
  await assertCanManageUserOverrides(a.user,id,t);
  const isSelf=a.user?.userId===id;
  const isRecoveryKey=["users.permissions.override","users.roles.manage"].includes(permissionKey);
  await prisma.$transaction(async(tx:any)=>{
   const branch=await targetGuard(tx,a.user,id,t,isSelf?[permissionKey]:undefined,isSelf&&isRecoveryKey);
   const before=await effectiveInTx(t,id,branch,tx);
   await RoleService.removeUserPermissionOverride(t,id,permissionKey,tx);
   const after=await effectiveInTx(t,id,branch,tx);
   if(isSelf){
    await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(t,id,after,tx);
    await recordRbacAuditLog({tenantId:t,branchId:branch,userId:a.user?.userId||null,action:"UPDATE",entity:"UserPermissionOverride",entityId:`${id}:${permissionKey}`,before:{effectivePermissions:[...before]},after:{effectivePermissions:[...after],removedOverride:permissionKey},ipAddress:req.ip||null},tx);
   }else{
    await GrantCeilingService.assertNoPrivilegeGainAboveActor(a.user as any,id,t,before,after,a.user?.branchId||null,tx);
   }
  },{isolationLevel:"Serializable"});
  PermissionService.invalidateUserCache(t,id);
  return res.json({success:true,message:"تم إلغاء الاستثناء واستعادة الصلاحية الافتراضية للدور"});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||500).json({success:false,code:e.code||e.message,error:e.message});}
});

/**
 * POST /api/rbac/users/:id/overrides/batch
 * Apply only explicitly changed per-user overrides atomically.
 * INHERIT removes the individual override; it never creates a DENY.
 */
router.post("/users/:id/overrides/batch", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const { id } = req.params;
    const changes = req.body?.changes;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!id || !Array.isArray(changes)) return res.status(400).json({ success: false, error: "قائمة تغييرات الاستثناءات غير صالحة" });
    if (authReq.user?.userId === id) {
      throw new GrantCeilingError(403, "SELF_ESCALATION_FORBIDDEN", "Users cannot change their own permission overrides.");
    }
    if (!hasReadyDatabase() || typeof (prisma as any).$transaction !== "function") {
      return res.status(503).json({ success: false, error: "قاعدة البيانات غير متاحة لحفظ استثناءات الصلاحيات" });
    }
    const tenantPermissions = PermissionService.getTenantPermissions();
    const allowedKeys = new Set(tenantPermissions.map(({ key }) => key));
    const normalized = new Map<string, "ALLOW" | "DENY" | "INHERIT">();
    for (const item of changes) {
      const permissionKey = item?.permissionKey;
      const effect = item?.effect;
      if (typeof permissionKey !== "string" || !allowedKeys.has(permissionKey) ||
          permissionKey === "*" || permissionKey.startsWith("platform.") ||
          permissionKey === "system.admin_reset" ||
          !["ALLOW", "DENY", "INHERIT"].includes(effect) ||
          normalized.has(permissionKey)) {
        return res.status(400).json({ success: false, error: "تتضمن تغييرات الاستثناءات مفتاحاً غير معتمد أو حالة غير صالحة أو مكررة" });
      }
      normalized.set(permissionKey, effect);
    }
    if (normalized.size === 0) return res.json({ success: true, data: { changed: [] }, message: "لا توجد تغييرات لحفظها" });

    await assertCanManageUserOverrides(authReq.user, id, tenantId);
    const auditChanges: Array<{ permissionKey: string; previous: string | null; next: string }> = [];
    await (prisma as any).$transaction(async (tx: any) => {
      const branchId = await targetGuard(tx, authReq.user, id, tenantId);
      const before = await effectiveInTx(tenantId, id, branchId, tx);
      const current = await RoleService.getUserPermissionOverrides(tenantId, id, tx);
      const currentMap = new Map<string, "ALLOW" | "DENY">(
        current.filter((entry: any) => allowedKeys.has(entry.permissionKey) &&
          (entry.effect === "ALLOW" || entry.effect === "DENY"))
          .map((entry: any) => [entry.permissionKey, entry.effect])
      );

      for (const [permissionKey, effect] of normalized) {
        const previous = currentMap.get(permissionKey) || null;
        if (previous === effect || (effect === "INHERIT" && previous === null)) continue;
        if (effect === "INHERIT") {
          await RoleService.removeUserPermissionOverride(tenantId, id, permissionKey, tx);
          currentMap.delete(permissionKey);
        } else {
          await RoleService.setUserPermissionOverride(tenantId, id, permissionKey, effect, tx);
          currentMap.set(permissionKey, effect);
        }
        auditChanges.push({ permissionKey, previous, next: effect });
      }

      if (auditChanges.length === 0) return;
      const after = await effectiveInTx(tenantId, id, branchId, tx);
      await GrantCeilingService.assertNoPrivilegeGainAboveActor(
        authReq.user as any, id, tenantId, before, after, authReq.user?.branchId || null, tx
      );
      await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(tenantId, id, after, tx);
      await recordRbacAuditLog({
        tenantId,
        branchId,
        userId: authReq.user?.userId || null,
        action: "UPDATE",
        entity: "UserPermissionOverride",
        entityId: id,
        before: { effectivePermissions: [...before], overrides: current.filter((entry: any) => allowedKeys.has(entry.permissionKey)).map((entry: any) => ({ permissionKey: entry.permissionKey, effect: entry.effect })) },
        after: { effectivePermissions: [...after], changes: auditChanges },
        ipAddress: req.ip || null
      }, tx);
    }, { isolationLevel: "Serializable" });

    if (auditChanges.length > 0) PermissionService.invalidateUserCache(tenantId, id);
    return res.json({
      success: true,
      data: { changed: auditChanges },
      message: "تم حفظ تغييرات استثناءات المستخدم بصورة ذرية"
    });
  } catch (error: any) {
    if (sendGrantError(error, res)) return;
    return res.status(error?.statusCode || 500).json({ success: false, code: error?.code || error?.message, error: error?.message || "تعذر حفظ استثناءات الصلاحيات" });
  }
});

/**
 * GET /api/rbac/users/:id/permission-breakdown
 * Explain every tenant permission: role grants, individual override and final result.
 */
/**
 * POST /api/rbac/users/:id/restore-defaults
 * Remove all individual permission overrides for a user, restoring role defaults.
 */
router.post("/users/:id/restore-defaults",async(req,res:Response)=>{
 try{
  const a=req as AuthenticatedRequest,t=(a.user?.tenantId||(req as any).tenantId) as string|undefined;
  if(!t)return res.status(403).json({success:false,error:"سياق المؤسسة غير متوفر"});
  const{id}=req.params;
  if(!id)return res.status(400).json({success:false,error:"معرف المستخدم مطلوب"});
  if(!hasReadyDatabase())return res.status(503).json({success:false,error:"قاعدة البيانات غير متاحة لاستعادة الصلاحيات"});
  await assertCanManageUserOverrides(a.user,id,t);
  const isSelf=a.user?.userId===id;
  await prisma.$transaction(async(tx:any)=>{
   const currentOverrides=await RoleService.getUserPermissionOverrides(t,id,tx);
   const selfKeys=currentOverrides.map((item:any)=>item.permissionKey).filter(Boolean);
   const branch=await targetGuard(tx,a.user,id,t,isSelf?selfKeys:undefined,isSelf);
   const before=await effectiveInTx(t,id,branch,tx);
   const valid=PermissionService.getTenantPermissions().map(({key})=>key);
   if(!tx.userPermissionOverride?.deleteMany)throw new Error("OVERRIDE_PERSISTENCE_UNAVAILABLE");
   await tx.userPermissionOverride.deleteMany({where:{tenantId:t,userId:id,permission:{key:{in:valid}}}});
   const after=await effectiveInTx(t,id,branch,tx);
   if(isSelf){
    await GrantCeilingService.assertLastActiveOwnerRecoveryPermissions(t,id,after,tx);
    await recordRbacAuditLog({tenantId:t,branchId:branch,userId:a.user?.userId||null,action:"UPDATE",entity:"UserPermissionOverride",entityId:id,before:{effectivePermissions:[...before],overrideKeys:selfKeys},after:{effectivePermissions:[...after],restoredRoleDefaults:true},ipAddress:req.ip||null},tx);
   }else{
    await GrantCeilingService.assertNoPrivilegeGainAboveActor(a.user as any,id,t,before,after,a.user?.branchId||null,tx);
   }
  },{isolationLevel:"Serializable"});
  PermissionService.invalidateUserCache(t,id);
  if(!isSelf)await recordRbacAuditLog({tenantId:t,branchId:a.user?.branchId||null,userId:a.user?.userId||null,action:"UPDATE",entity:"UserPermissionOverride",entityId:id,after:{restoredRoleDefaults:true},ipAddress:req.ip||null});
  return res.json({success:true,message:"تمت إزالة جميع الاستثناءات الفردية واستعادة الصلاحيات الافتراضية للمستخدم"});
 }catch(e:any){if(sendGrantError(e,res))return;return res.status(e.statusCode||500).json({success:false,code:e.code||e.message,error:e.message});}
});

router.get("/users/:id/permission-breakdown", requirePermission("users.permissions.override"), async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const userId = req.params.id;
    if (!tenantId) return res.status(403).json({ success: false, error: "سياق المؤسسة غير متوفر" });
    if (!userId) return res.status(400).json({ success: false, error: "معرف المستخدم مطلوب" });
    const targetRole = await resolveTenantTargetRole(tenantId, userId);
    if (targetRole === undefined) return res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
    const requestedBranchId = typeof req.query.branchId === "string" && req.query.branchId.trim() ? req.query.branchId.trim() : null;
    const branchAssignment = await (prisma as any).branchUser.findFirst({
      where: { tenantId, userId, branch: { tenantId, isActive: true } },
      orderBy: { isDefault: "desc" },
      select: { branchId: true }
    });
    const branchId = branchAssignment?.branchId || null;
    if (requestedBranchId && requestedBranchId !== branchId) {
      return res.status(403).json({ success: false, error: "BRANCH_CONTEXT_MISMATCH" });
    }
    const [bindings, overrides, effective] = await Promise.all([
      RoleService.getUserRoles(tenantId, userId),
      RoleService.getUserPermissionOverrides(tenantId, userId),
      AuthorizationService.getUserEffectivePermissions(tenantId, userId, targetRole || null, branchId)
    ]);
    const tenantPermissions = PermissionService.getTenantPermissions();
    const validKeys = new Set(tenantPermissions.map(({ key }) => key));
    const scopedBindings = bindings.filter(binding => !branchId || !binding.branchId || binding.branchId === branchId);
    const roleGrants = new Map<string, string[]>();
    for (const binding of scopedBindings) {
      const role = await RoleService.getRoleById(binding.roleId, tenantId);
      const roleKeys = role?.permissions || PermissionService.getSystemRolePermissions(binding.roleName || "");
      const bindingRoleName = binding.roleName || role?.name || binding.roleId;
      for (const key of roleKeys) {
        if (!validKeys.has(key)) continue;
        const names = roleGrants.get(key) || [];
        if (!names.includes(bindingRoleName)) names.push(bindingRoleName);
        roleGrants.set(key, names);
      }
    }
    const overrideMap = new Map(
      overrides.filter(item => validKeys.has(item.permissionKey) && ["ALLOW", "DENY"].includes(item.effect))
        .map(item => [item.permissionKey, item.effect])
    );
    const permissionBreakdown = tenantPermissions.map(permission => {
      const grantedByRoles = roleGrants.get(permission.key) || [];
      const override = overrideMap.get(permission.key) || null;
      return {
        ...permission,
        grantedByRoles,
        override,
        effective: effective.has(permission.key),
        source: override === "DENY" ? "DENY" : override === "ALLOW" ? "ALLOW" : grantedByRoles.length ? "ROLE" : "NONE"
      };
    });
    // Return the complete approved tenant catalog. Platform and emergency keys
    // are excluded by getTenantPermissions() before this response is built.
    return res.json({
      success: true,
      data: { userId, branchId, permissionCount: permissionBreakdown.length, permissionBreakdown }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/rbac/users/:id/effective-permissions
 * Get user computed effective permissions
 */
router.get("/users/:id/effective-permissions", async (req, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const tenantId = (authReq.user?.tenantId || (req as any).tenantId) as string | undefined;
    const currentUserId = authReq.user?.userId;
    const { id } = req.params;
    if (!tenantId || !currentUserId) {
      return res.status(403).json({ success: false, error: "TRUSTED_AUTH_CONTEXT_REQUIRED" });
    }

    const isSelf = id === currentUserId;
    if (!isSelf) {
      const canViewUsers = await AuthorizationService.can({
        userId: currentUserId,
        username: authReq.user?.username,
        role: authReq.user?.role,
        tenantId
      }, "users.view", { tenantId, branchId: null });
      if (!canViewUsers) {
        return res.status(403).json({ success: false, error: "PERMISSION_DENIED" });
      }
    }

    const requestedBranchId = isSelf
      ? (authReq.user?.branchId || null)
      : (typeof req.query.branchId === 'string' && req.query.branchId.trim() ? req.query.branchId.trim() : null);
    if (isSelf && typeof req.query.branchId === "string" && req.query.branchId.trim() !== String(authReq.user?.branchId || ""))
      return res.status(403).json({ success: false, error: "BRANCH_SCOPE_MISMATCH" });
    const targetRole = await resolveTenantTargetRole(tenantId, id);
    if (targetRole === undefined) return res.status(404).json({ success: false, error: "المستخدم غير موجود ضمن المؤسسة" });
    const permissions = await AuthorizationService.getUserEffectivePermissions(tenantId, id, targetRole || null, requestedBranchId);
    res.setHeader("Cache-Control", "private, no-store");
    return res.json({
      success: true,
      data: { userId: id, effectivePermissions: Array.from(permissions) }
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
