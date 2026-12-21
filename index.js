require('dotenv').config({ path: require('path').join(__dirname, '.env'), quiet: true });
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { businessDate } = require('./business-date');
const cors = require('cors');
const { PrismaClient } = require('@prisma/client');
const nodemailer = require('nodemailer');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
// Passwords must never leave the API, including nested employee relations.
app.set('json replacer', require('./public-json').publicJson);
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
  }
});

// Map to store connected desktop agent sockets
// Key: employeeId, Value: socket.id
const userSockets = new Map();

io.on('connection', (socket) => {
  socket.on('identify', (employeeId) => {
    userSockets.set(employeeId, socket.id);
    console.log(`Desktop agent connected: Employee ${employeeId}`);
  });

  socket.on('disconnect', () => {
    // Remove the socket from the map on disconnect
    for (const [empId, socketId] of userSockets.entries()) {
      if (socketId === socket.id) {
        userSockets.delete(empId);
        console.log(`Desktop agent disconnected: Employee ${empId}`);
        break;
      }
    }
  });
});

// Fast lightweight health check for Desktop Agent connectivity testing
app.get('/api/ping', (req, res) => {
  res.json({ status: 'ok', time: Date.now() });
});

const prisma = new PrismaClient();
const PORT = process.env.PORT || 3016;

app.use(cors());
app.use(express.json());

app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$runCommandRaw({ ping: 1 });
    res.json({ status: 'ok', database: 'connected' });
  } catch {
    res.status(503).json({ status: 'unavailable', database: 'disconnected' });
  }
});

// Real SMTP service setup
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: process.env.SMTP_PORT || 587,
  secure: process.env.SMTP_PORT == 465, // true for 465, false for other ports
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

if (process.env.SMTP_HOST && process.env.SMTP_USER) transporter.verify().then(() => {
  console.log('Real Email service connected and ready to send messages.');
}).catch(() => console.warn('SMTP verification failed. Check SMTP configuration.'));

// APIs

// Admin Auth
app.post('/api/admin/signup', async (req, res) => {
  const { email, password } = req.body;
  try {
    const existing = await prisma.admin.findUnique({ where: { email } });
    if (existing) return res.status(400).json({ error: 'Admin already exists' });
    const admin = await prisma.admin.create({ data: { email, password } });
    res.json({ message: 'Admin created successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error creating admin' });
  }
});

const adminTokens = new Map();

function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/);
  if (!match || !adminTokens.has(match[1])) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }
  req.adminSession = adminTokens.get(match[1]);
  next();
}

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const admin = await prisma.admin.findUnique({ where: { email } });
    if (!admin || admin.password !== password) return res.status(401).json({ error: 'Invalid credentials' });
    const token = crypto.randomBytes(32).toString('hex');
    adminTokens.set(token, { email: admin.email, createdAt: Date.now() });
    res.json({ message: 'Login successful', token });
  } catch (err) {
    res.status(500).json({ error: 'Login error' });
  }
});

app.post('/api/admin/logout', (req, res) => {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/);
  if (match) adminTokens.delete(match[1]);
  res.json({ message: 'Logged out' });
});

app.get('/api/admin/employee-passwords', requireAdmin, async (_req, res) => {
  try {
    const employees = await prisma.employee.findMany({
      select: { id: true, password: true }
    });
    const passwords = {};
    for (const emp of employees) {
      passwords[emp.id] = emp.password ?? '';
    }
    res.json({ passwords });
  } catch (err) {
    console.error('Failed to fetch employee passwords:', err);
    res.status(500).json({ error: 'Failed to fetch employee passwords' });
  }
});

// Remote Action Endpoint
app.post('/api/admin/remote-action', async (req, res) => {
  const { employeeId, action } = req.body;

  if (!employeeId || !action) {
    return res.status(400).json({ error: 'Missing employeeId or action' });
  }

  const socketId = userSockets.get(employeeId);
  if (!socketId) {
    return res.status(404).json({ error: 'Employee desktop agent is not currently connected' });
  }

  // Emit the action to the specific employee's socket
  io.to(socketId).emit('remote-action', { action });
  console.log(`Sent remote action '${action}' to Employee ${employeeId}`);

  res.json({ message: `Action ${action} sent successfully` });
});

// Helper to find an employee case-insensitively
async function findEmployeeCaseInsensitive(id) {
  if (!id) return null;
  const cleanId = String(id).trim();
  // 1. Direct match
  let emp = await prisma.employee.findUnique({ where: { id: cleanId } });
  if (emp) return emp;

  // 2. Uppercase match (standard format)
  emp = await prisma.employee.findUnique({ where: { id: cleanId.toUpperCase() } });
  if (emp) return emp;

  // 3. Lowercase match
  emp = await prisma.employee.findUnique({ where: { id: cleanId.toLowerCase() } });
  if (emp) return emp;

  // 4. Mongo insensitive mode
  return await prisma.employee.findFirst({
    where: { id: { equals: cleanId, mode: 'insensitive' } }
  });
}

// Employee Auth
app.post('/api/employees/login', async (req, res) => {
  const { employeeId, password } = req.body;
  try {
    const emp = await findEmployeeCaseInsensitive(employeeId);
    if (!emp || emp.password !== (password ? String(password).trim() : '')) {
      return res.status(401).json({ error: 'Invalid ID or Password' });
    }

    const sessionId = Date.now().toString() + Math.random().toString(36).substring(2);

    // Only emit force-logout and update tracking session if logging in from the Desktop Agent
    if (req.body.source === 'desktop') {
      io.emit('force-logout', { employeeId: emp.id, activeSessionId: sessionId });

      await prisma.liveTracking.upsert({
        where: { employeeId: emp.id },
        update: { activeSessionId: sessionId, forceLogout: false },
        create: {
          employeeId: emp.id,
          status: 'OFFLINE',
          activeSessionId: sessionId
        }
      });
    }

    res.json({ message: 'Login successful', employeeId: emp.id, hasChangedPassword: emp.hasChangedPassword, sessionId });
  } catch (err) {
    res.status(500).json({ error: 'Login error' });
  }
});

app.post('/api/employees/change-password', async (req, res) => {
  const { employeeId, newPassword } = req.body;
  if (typeof newPassword !== 'string' || newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const emp = await findEmployeeCaseInsensitive(employeeId);
    if (!emp) return res.status(404).json({ error: 'Employee not found' });

    await prisma.employee.update({
      where: { id: emp.id },
      data: { password: newPassword, hasChangedPassword: true }
    });
    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// Get all employees
app.get('/api/employees', async (req, res) => {
  const employees = await prisma.employee.findMany();
  res.json(employees);
});

// Add employee
app.post('/api/employees', async (req, res) => {
  const { name, email, monthlySalary } = req.body;

  try {
    const existing = await prisma.employee.findUnique({ where: { email } });
    if (existing) {
      return res.status(400).json({ error: 'Employee with this email already exists' });
    }

    const id = Math.random().toString(36).substring(2, 7).toUpperCase();
    const tempPassword = Math.floor(100000 + Math.random() * 900000).toString(); // 6 digit PIN
    const salaryMonthly = parseFloat(monthlySalary) || 0;
    const salaryDaily = Number((salaryMonthly / 24).toFixed(2));
    const salaryHourly = Number((salaryDaily / 8).toFixed(2));

    const employee = await prisma.employee.create({
      data: {
        id,
        name,
        email,
        password: tempPassword,
        monthlySalary: salaryMonthly,
        dailySalary: salaryDaily,
        hourlySalary: salaryHourly
      }
    });

    if (transporter) {
      transporter.sendMail({
        from: `"Admin System" <${process.env.SMTP_USER}>`,
        to: email,
        subject: 'Your Employee Portal Credentials',
        text: `Hello ${name},\n\nWelcome! Your Employee Portal credentials are:\n\nEmployee ID: ${id}\nTemporary Password: ${tempPassword}\n\nPlease login at https://app.subhadapolymers.in/`
      }).then(() => console.log(`Sent temporary password to ${email}`))
        .catch(err => console.error('Failed to send credentials email', err));
    }

    io.emit('data-update');
    res.json(employee);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Failed to create employee' });
  }
});

// Get all leave requests
app.get('/api/leaves', async (req, res) => {
  const leaves = await prisma.leaveRequest.findMany({
    include: { employee: true }
  });
  res.json(leaves);
});

// Get leave requests for a specific employee
app.get('/api/leaves/employee/:employeeId', async (req, res) => {
  try {
    const emp = await findEmployeeCaseInsensitive(req.params.employeeId);
    const targetId = emp ? emp.id : req.params.employeeId;
    const leaves = await prisma.leaveRequest.findMany({
      where: { employeeId: targetId },
      orderBy: { createdAt: 'desc' }
    });
    res.json(leaves);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch employee leaves' });
  }
});

// Submit a leave request
app.post('/api/leaves', async (req, res) => {
  const { employeeId, startDate, endDate, reason, leaveType, duration } = req.body;

  if (!startDate || !endDate || !Number.isFinite(Date.parse(startDate)) ||
    !Number.isFinite(Date.parse(endDate)) || new Date(endDate) < new Date(startDate) ||
    !['FULL_DAY', 'HALF_DAY', 'HOURLY'].includes(leaveType || 'FULL_DAY')) {
    return res.status(400).json({ error: 'Provide a valid leave type and date range.' });
  }

  try {
    // Check if employee exists first (case-insensitively)
    const employee = await findEmployeeCaseInsensitive(employeeId);

    if (!employee) {
      return res.status(404).json({ error: 'Invalid Employee ID. Please check and try again.' });
    }

    const leave = await prisma.leaveRequest.create({
      data: {
        employeeId: employee.id,
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        leaveType: leaveType || 'FULL_DAY',
        duration: duration || null,
        reason,
        status: 'PENDING'
      },
      include: { employee: true }
    });

    // Admin email notification
    const formatDate = (d) => new Date(d).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric' });
    const formattedStart = formatDate(startDate);
    const formattedEnd = formatDate(endDate);

    let durationText = `${formattedStart} ➔ ${formattedEnd}`;
    if (leaveType === 'HALF_DAY') {
      durationText = `${formattedStart} (Half Day - ${duration})`;
    } else if (leaveType === 'HOURLY') {
      durationText = `${formattedStart} (Hourly - ${duration} Hours)`;
    }

    if (transporter) {
      transporter.sendMail({
        from: `"Leave System" <${process.env.SMTP_USER}>`,
        to: process.env.ADMIN_EMAIL,
        subject: `New Leave Request from ${leave.employee.name}`,
        text: `${leave.employee.name} requested leave: ${durationText}. Reason: ${reason}. Approve: https://api.subhadapolymers.in/api/leaves/${leave.id}/approve?status=APPROVED`,
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px; border: 1px solid #e5e7eb; border-radius: 8px; max-width: 600px;">
            <h2 style="color: #333;">New Leave Request</h2>
            <p><b>Employee:</b> ${leave.employee.name} (ID: ${employeeId})</p>
            <p><b>Duration:</b> ${durationText}</p>
            <p style="padding: 10px; background-color: #f9fafb; border-left: 4px solid #4F46E5;"><b>Reason:</b> ${reason}</p>
            <div style="margin-top: 20px;">
              <a href="https://api.subhadapolymers.in/api/leaves/${leave.id}/approve?status=APPROVED" style="background-color: #22c55e; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; font-weight: bold; margin-right: 10px;">Approve</a>
              <a href="https://api.subhadapolymers.in/api/leaves/${leave.id}/approve?status=REJECTED" style="background-color: #ef4444; color: white; padding: 10px 20px; text-decoration: none; border-radius: 4px; font-weight: bold;">Reject</a>
            </div>
          </div>
        `
      }).then(() => console.log('Real email sent to Admin successfully.'))
        .catch(err => console.error('Failed to send real email', err));
    }

    io.emit('data-update');
    res.json(leave);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create leave request' });
  }
});

// Approve/Reject leave via GET (for email links)
app.get('/api/leaves/:id/approve', async (req, res) => {
  const { id } = req.params;
  const { status } = req.query; // 'APPROVED' or 'REJECTED'
  const finalStatus = status || 'APPROVED';
  if (!['APPROVED', 'REJECTED'].includes(finalStatus)) return res.status(400).json({ error: 'Invalid leave status' });

  try {
    const leave = await prisma.leaveRequest.update({
      where: { id: id },
      data: { status: finalStatus },
      include: { employee: true }
    });

    // Send email to the employee
    const mailOptions = {
      from: process.env.SMTP_USER,
      to: leave.employee.email,
      subject: `Leave Request ${finalStatus}`,
      text: `Hello ${leave.employee.name},\n\nYour leave request from ${new Date(leave.startDate).toLocaleDateString()} to ${new Date(leave.endDate).toLocaleDateString()} has been ${finalStatus}.\n\nBest regards,\nAdmin`
    };

    transporter.sendMail(mailOptions)
      .then(() => console.log(`Notification email sent to ${leave.employee.email}`))
      .catch(console.error);

    // Quick return for email link clicks
    io.emit('data-update');
    res.send(`<h1>Leave has been ${finalStatus}</h1><p>The employee has been notified.</p><script>setTimeout(() => window.close(), 3000)</script>`);
  } catch (err) {
    console.error(err);
    res.status(500).send('Failed to process request');
  }
});

// Approve/Reject leave via PUT (for Admin UI)
app.put('/api/leaves/:id', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!['APPROVED', 'REJECTED'].includes(status)) return res.status(400).json({ error: 'Invalid leave status' });
  try {
    const leave = await prisma.leaveRequest.update({
      where: { id: id },
      data: { status },
      include: { employee: true }
    });

    const mailOptions = {
      from: process.env.SMTP_USER,
      to: leave.employee.email,
      subject: `Leave Request ${status}`,
      text: `Hello ${leave.employee.name},\n\nYour leave request from ${new Date(leave.startDate).toLocaleDateString()} to ${new Date(leave.endDate).toLocaleDateString()} has been ${status}.\n\nBest regards,\nAdmin`
    };

    transporter.sendMail(mailOptions).catch(console.error);

    io.emit('data-update');
    res.json(leave);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update leave status' });
  }
});

// Delete employee
app.delete('/api/employees/:id', async (req, res) => {
  const { id } = req.params;
  try {
    // Delete their leaves first (cascade)
    await prisma.leaveRequest.deleteMany({ where: { employeeId: id } });
    await prisma.employee.delete({ where: { id: id } });
    io.emit('data-update');
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete employee' });
  }
});

// Update employee
app.put('/api/employees/:id', async (req, res) => {
  const { id } = req.params;
  const { newId, name, email, role, password, monthlySalary } = req.body;
  try {
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (email !== undefined) updateData.email = email;
    if (role !== undefined) updateData.role = role;
    if (password !== undefined && password !== '') updateData.password = password;

    if (monthlySalary !== undefined && monthlySalary !== '' && monthlySalary !== null) {
      const salaryMonthly = parseFloat(monthlySalary) || 0;
      const salaryDaily = Number((salaryMonthly / 24).toFixed(2));
      const salaryHourly = Number((salaryDaily / 8).toFixed(2));
      updateData.monthlySalary = salaryMonthly;
      updateData.dailySalary = salaryDaily;
      updateData.hourlySalary = salaryHourly;
    }

          const trimmedNewId = typeof newId === 'string' ? newId.trim() : newId;
          if (trimmedNewId && trimmedNewId !== id) {
            let newEmpData = null;
            const maxAttempts = 3;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
              try {
                newEmpData = await prisma.$transaction(async (tx) => {
                  const oldEmp = await tx.employee.findUnique({ where: { id } });
                  if (!oldEmp) {
                    const notFound = new Error('Employee not found');
                    notFound.statusCode = 404;
                    throw notFound;
                  }
                  if (await tx.employee.findUnique({ where: { id: trimmedNewId } })) {
                    const exists = new Error('Employee ID already exists');
                    exists.statusCode = 409;
                    throw exists;
                  }
                  // MongoDB IDs are immutable. Release the unique email before creating the replacement record.
                  const migrated = { ...oldEmp, ...updateData, id: trimmedNewId };
                  await tx.employee.update({ where: { id }, data: { email: crypto.randomUUID() + '@migration.invalid' } });
                  await tx.employee.create({ data: migrated });
                  for (const model of ['leaveRequest', 'attendance', 'activityLog', 'appActivity', 'liveTracking']) {
                    await tx[model].updateMany({ where: { employeeId: id }, data: { employeeId: trimmedNewId } });
                  }
                  await tx.employee.delete({ where: { id } });
                  return migrated;
                }, { maxWait: 10000, timeout: 30000 });
                break;
              } catch (txErr) {
                if (txErr.code === 'P2034' && attempt < maxAttempts) {
                  await new Promise(resolve => setTimeout(resolve, 150 * attempt));
                  continue;
                }
                throw txErr;
              }
    }
    io.emit('data-update');
    return res.json(newEmpData);
  } else {
    const employee = await prisma.employee.update({
      where: { id: id },
      data: updateData
    });
    io.emit('data-update');
    return res.json(employee);
  }
} catch (err) {
  console.error('Error updating employee:', err);
  res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update employee' });
}
});

// Lightweight fast-polling status check for instantaneous lockdown
app.get('/api/telemetry/status/:employeeId/:sessionId', async (req, res) => {
  const { employeeId, sessionId } = req.params;
  try {
    const existingLive = await prisma.liveTracking.findUnique({ where: { employeeId } });
    if (!existingLive) return res.json({ forceLogout: false });

    const isHijacked = existingLive.activeSessionId && sessionId && sessionId !== 'null' && existingLive.activeSessionId !== sessionId;

    // Strict enforcement: if the agent doesn't send a session ID but the DB has one, it's an old agent or unauthorized.
    const isOldAgent = existingLive.activeSessionId && (!sessionId || sessionId === 'null');

    const isForced = existingLive.forceLogout;

    if (isHijacked || isForced || isOldAgent) {
      return res.json({ forceLogout: true });
    }
    return res.json({ forceLogout: false });
  } catch (err) {
    res.json({ forceLogout: false });
  }
});

// Telemetry API for Desktop Agent
app.post('/api/telemetry/heartbeat', async (req, res) => {
  const { employeeId, status, systemBootTime, reason, sessionId } = req.body;
  const today = businessDate();

  try {
    // Check if a forced logout is pending or if the session is hijacked
    const existingLive = await prisma.liveTracking.findUnique({ where: { employeeId } });

    // NEW SESSION HIJACK CHECK (Strict)
    if (existingLive && existingLive.activeSessionId && (!sessionId || existingLive.activeSessionId !== sessionId)) {
      console.log(`Session mismatch or missing for ${employeeId}. Forcing logout.`);
      return res.json({ success: true, forceLogout: true });
    }

    if (existingLive && existingLive.forceLogout && status === 'ACTIVE') {
      // Clear the flag but keep the existing TEMP_ACTIVE state intact in the DB
      await prisma.liveTracking.update({
        where: { employeeId },
        data: { forceLogout: false }
      });
      return res.json({ success: true, forceLogout: true });
    }

    // 1. Log the activity
    await prisma.activityLog.create({
      data: {
        employeeId,
        status,
        tempReason: status === 'TEMP_ACTIVE' ? reason : null
      }
    });

    // Upsert LiveTracking
    await prisma.liveTracking.upsert({
      where: { employeeId },
      update: {
        lastSeen: new Date(),
        lastActiveTime: status === 'ACTIVE' ? new Date() : undefined,
        status: status,
        tempReason: status === 'TEMP_ACTIVE' ? reason : null
      },
      create: {
        employeeId,
        lastSeen: new Date(),
        lastActiveTime: status === 'ACTIVE' ? new Date() : new Date(),
        status: status,
        tempReason: status === 'TEMP_ACTIVE' ? reason : null
      }
    });

    // 2. Process daily attendance
    let attendance = await prisma.attendance.findUnique({
      where: { employeeId_date: { employeeId, date: today } }
    });

    if (status === 'ACTIVE') {
      if (!attendance) {
        // First ping of the day, create attendance
        attendance = await prisma.attendance.create({
          data: {
            employeeId,
            date: today,
            clockIn: new Date(),
            systemBootTime: systemBootTime ? new Date(systemBootTime) : null,
            totalMinutes: 0
          }
        });
      } else if (attendance.clockOut) {
        // They came back online after being clocked out, resume
        await prisma.attendance.update({
          where: { id: attendance.id },
          data: { clockOut: null }
        });
      } else {
        // They were already active, increment their total worked minutes (assuming 1 ping per minute)
        await prisma.attendance.update({
          where: { id: attendance.id },
          data: { totalMinutes: { increment: 1 } }
        });
      }
    } else if (status === 'OFFLINE' || status === 'ADMIN_DECLINED') {
      if (attendance && !attendance.clockOut) {
        const liveRecord = await prisma.liveTracking.findUnique({ where: { employeeId } });
        await prisma.attendance.update({
          where: { id: attendance.id },
          data: { clockOut: liveRecord?.lastActiveTime || new Date() }
        });
      }
    } else if (status === 'TEMP_ACTIVE') {
      if (attendance) {
        await prisma.attendance.update({
          where: { id: attendance.id },
          data: { tempReason: reason }
        });
      }
    }
    // Note: If status === 'IDLE' or 'LOCKED', we do NOT clock them out immediately.

    // Tell all connected Admins that a live update just occurred
    io.emit('live-update');

    res.json({ success: true, forceLogout: false });
  } catch (err) {
    console.error('Telemetry error', err);
    res.status(500).json({ error: 'Failed to process telemetry' });
  }
});

// Temp Work Endpoint (Called from Frontend)
app.post('/api/telemetry/temp-work', async (req, res) => {
  const { employeeId, reason } = req.body;
  const today = businessDate();

  try {
    // 1. Log the activity
    await prisma.activityLog.create({
      data: { employeeId, status: 'TEMP_ACTIVE', tempReason: reason }
    });

    // 2. Update LiveTracking to force logout on next heartbeat
    await prisma.liveTracking.upsert({
      where: { employeeId },
      update: {
        lastSeen: new Date(),
        status: 'TEMP_ACTIVE',
        tempReason: reason,
        forceLogout: true
      },
      create: {
        employeeId,
        lastSeen: new Date(),
        lastActiveTime: new Date(),
        status: 'TEMP_ACTIVE',
        tempReason: reason,
        forceLogout: true
      }
    });

    // 3. Update daily attendance record
    const attendance = await prisma.attendance.findUnique({
      where: { employeeId_date: { employeeId, date: today } }
    });

    if (attendance) {
      await prisma.attendance.update({
        where: { id: attendance.id },
        data: { tempReason: reason }
      });
    }

    io.emit('live-update');
    res.json({ success: true });
  } catch (err) {
    console.error('Temp Work error', err);
    res.status(500).json({ error: 'Failed to process temp work' });
  }
});

// Telemetry endpoint for App Tracking
app.post('/api/telemetry/app', async (req, res) => {
  const { employeeId, appName, durationSec } = req.body;
  if (!employeeId || !appName || !durationSec) return res.status(400).json({ error: 'Missing data' });

  const today = businessDate();
  try {
    const savedActivity = await prisma.appActivity.create({
      data: {
        employeeId,
        date: today,
        appName,
        durationSec
      }
    });

    // Broadcast real-time update
    io.emit('app-activity-update', savedActivity);

    res.json({ success: true });
  } catch (err) {
    console.error('App telemetry error', err);
    res.status(500).json({ error: 'Failed to process app telemetry' });
  }
});

// Admin Live Tracking Dashboard API
app.get('/api/attendance/live', async (req, res) => {
  const today = businessDate();
  try {
    const employees = await prisma.employee.findMany();

    // Get all attendances for today
    const attendances = await prisma.attendance.findMany({
      where: { date: today }
    });

    // Get the latest activity for each employee
    const latestActivities = await prisma.activityLog.groupBy({
      by: ['employeeId'],
      _max: { timestamp: true }
    });

    // We need to fetch the actual status for those latest timestamps
    const activityStatuses = {};
    for (const act of latestActivities) {
      if (act._max.timestamp) {
        const fullAct = await prisma.activityLog.findFirst({
          where: { employeeId: act.employeeId, timestamp: act._max.timestamp }
        });
        if (fullAct) {
          // If the last activity was more than 3 minutes ago, assume OFFLINE (agent crashed/disconnected)
          const isStale = (new Date() - new Date(fullAct.timestamp)) > (3 * 60 * 1000);
          activityStatuses[act.employeeId] = isStale ? 'OFFLINE' : fullAct.status;
        }
      }
    }

    const liveData = employees.map(emp => {
      const att = attendances.find(a => a.employeeId === emp.id);
      return {
        id: emp.id,
        name: emp.name,
        employeeId: emp.employeeId,
        department: emp.department,
        status: activityStatuses[emp.id] || 'OFFLINE',
        clockIn: att?.clockIn || null,
        clockOut: att?.clockOut || null,
        totalMinutes: att?.totalMinutes || 0
      };
    });

    res.json(liveData);
  } catch (err) {
    console.error('Failed to get live data', err);
    res.status(500).json({ error: 'Failed to fetch live data' });
  }
});

// Admin Detailed Timeline API
app.get('/api/attendance/employee/:id', async (req, res) => {
  const { id } = req.params;
  const dateStr = req.query.date || businessDate();
  try {
    const employee = await prisma.employee.findUnique({ where: { id } });
    if (!employee) return res.status(404).json({ error: 'Not found' });

    const attendance = await prisma.attendance.findUnique({
      where: { employeeId_date: { employeeId: id, date: dateStr } }
    });

    const startOfDay = new Date(dateStr);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(dateStr);
    endOfDay.setUTCHours(23, 59, 59, 999);

    const activities = await prisma.activityLog.findMany({
      where: {
        employeeId: id,
        timestamp: {
          gte: startOfDay,
          lte: endOfDay
        }
      },
      orderBy: { timestamp: 'desc' } // INVERTED: newest on top
    });

    // Filter consecutive duplicate statuses to build a clean timeline
    const timeline = [];
    let lastStatus = null;

    // Because it's inverted (newest first), we only push when it differs from the *previous* (which is chronologically next)
    for (const act of activities) {
      if (act.status !== lastStatus) {
        timeline.push(act);
        lastStatus = act.status;
      }
    }

    const appActivities = await prisma.appActivity.findMany({
      where: { employeeId: id, date: dateStr },
      orderBy: { timestamp: 'desc' }
    });

    res.json({
      employee: { name: employee.name, department: employee.department, employeeId: employee.employeeId },
      attendance,
      timeline,
      appActivities
    });
  } catch (err) {
    console.error('Failed to get timeline', err);
    res.status(500).json({ error: 'Failed to fetch timeline data' });
  }
});

// Admin Daily Attendance Log API
app.get('/api/attendance/daily', async (req, res) => {
  const dateStr = req.query.date || businessDate();
  try {
    const employees = await prisma.employee.findMany();
    const attendances = await prisma.attendance.findMany({
      where: { date: dateStr }
    });

    const approvedLeaves = await prisma.leaveRequest.findMany({
      where: { status: 'APPROVED' }
    });

    const isOverlapping = (leave, dateStr) => {
      const s = new Date(leave.startDate);
      s.setUTCHours(12, 0, 0, 0); // Shift to middle of day to ignore UTC offset bugs
      const e = new Date(leave.endDate);
      e.setUTCHours(12, 0, 0, 0);

      const target = new Date(dateStr);
      target.setUTCHours(12, 0, 0, 0);

      return s <= target && e >= target;
    };

    const dailyData = employees.map(emp => {
      const att = attendances.find(a => a.employeeId === emp.id);
      const leave = approvedLeaves.find(l => l.employeeId === emp.id && isOverlapping(l, dateStr));
      return {
        id: emp.id,
        name: emp.name,
        employeeId: emp.employeeId,
        department: emp.department,
        clockIn: att?.clockIn || null,
        clockOut: att?.clockOut || null,
        systemBootTime: att?.systemBootTime || null,
        tempReason: att?.tempReason || null,
        totalMinutes: att?.totalMinutes || 0,
        onLeave: !!leave,
        leaveType: leave ? leave.leaveType : null
      };
    });

    res.json(dailyData);
  } catch (err) {
    console.error('Failed to get daily attendance', err);
    res.status(500).json({ error: 'Failed to fetch daily attendance' });
  }
});

// Admin Monthly Attendance Log API
app.get('/api/attendance/monthly', async (req, res) => {
  const monthStr = req.query.month; // e.g. "2023-10"
  if (typeof monthStr !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) return res.status(400).json({ error: 'A valid YYYY-MM month is required' });

  try {
    const [employees, attendances, appActivities] = await Promise.all([
      prisma.employee.findMany({ select: { id: true, name: true } }),
      prisma.attendance.findMany({ where: { date: { startsWith: monthStr } }, orderBy: { date: 'asc' } }),
      prisma.appActivity.groupBy({
        by: ['employeeId', 'date', 'appName'],
        where: { date: { startsWith: monthStr } },
        _sum: { durationSec: true }
      })
    ]);
    const monthlyData = require('./monthly-report').monthlyReport(employees, attendances, appActivities);
    res.json(monthlyData);
  } catch (err) {
    console.error('Failed to get monthly attendance', err);
    res.status(500).json({ error: 'Failed to fetch monthly attendance' });
  }
});

// Helper to format average minutes from midnight to 12-hour AM/PM string
function formatAvgMinutes(avgMins) {
  if (avgMins === null || isNaN(avgMins)) return '--';
  let hours = Math.floor(avgMins / 60) % 24;
  let minutes = Math.round(avgMins % 60);
  if (minutes === 60) {
    hours = (hours + 1) % 24;
    minutes = 0;
  }
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const displayHours = hours % 12 === 0 ? 12 : hours % 12;
  const displayMinutes = minutes < 10 ? `0${minutes}` : minutes;
  return `${displayHours}:${displayMinutes} ${ampm}`;
}

// Holidays API
app.get('/api/holidays', async (req, res) => {
  const monthStr = req.query.month;
  try {
    const where = monthStr ? { date: { startsWith: monthStr } } : {};
    const holidays = await prisma.holiday.findMany({ where });
    res.json(holidays);
  } catch (err) {
    console.error('Failed to get holidays', err);
    res.status(500).json({ error: 'Failed to fetch holidays' });
  }
});

app.post('/api/holidays/toggle', async (req, res) => {
  const { date, title } = req.body;
  if (!date) return res.status(400).json({ error: 'Date is required' });

  try {
    const existing = await prisma.holiday.findUnique({ where: { date } });
    if (existing) {
      await prisma.holiday.delete({ where: { date } });
      io.emit('data-update');
      return res.json({ success: true, isHoliday: false });
    } else {
      const created = await prisma.holiday.create({
        data: { date, title: title || 'Public Holiday' }
      });
      io.emit('data-update');
      return res.json({ success: true, isHoliday: true, holiday: created });
    }
  } catch (err) {
    console.error('Failed to toggle holiday', err);
    res.status(500).json({ error: 'Failed to toggle holiday' });
  }
});

// Admin Monthly Salary Report API
app.get('/api/salary/monthly', async (req, res) => {
  const monthStr = req.query.month; // e.g. "2026-08"
  if (typeof monthStr !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr)) return res.status(400).json({ error: 'A valid YYYY-MM month is required' });

  try {
    const [year, month] = monthStr.split('-').map(Number);
    const daysInMonth = new Date(year, month, 0).getDate();
    const now = new Date();
    const isCurrentMonth = (now.getFullYear() === year && (now.getMonth() + 1) === month);
    const totalDaysToCount = isCurrentMonth ? now.getDate() : daysInMonth;

    const employees = await prisma.employee.findMany();
    const attendances = await prisma.attendance.findMany({
      where: { date: { startsWith: monthStr } }
    });
    const holidays = await prisma.holiday.findMany({
      where: { date: { startsWith: monthStr } }
    });
    const holidayDateSet = new Set(holidays.map(h => h.date));

    const report = employees.map(emp => {
      const empAttendances = attendances.filter(a => a.employeeId === emp.id);

      const daysPresent = empAttendances.filter(a => (a.totalMinutes || 0) >= 60).length;
      const reqNotMetDays = empAttendances.filter(a => (a.totalMinutes || 0) >= 60 && (a.totalMinutes || 0) < 420).length;
      const daysAbsent = Math.max(0, totalDaysToCount - daysPresent);

      const holidayWorkingDays = empAttendances.filter(a => {
        if ((a.totalMinutes || 0) < 60) return false;
        const d = new Date(`${a.date}T12:00:00Z`);
        const isSunday = d.getUTCDay() === 0;
        const isPublicHoliday = holidayDateSet.has(a.date);
        return isSunday || isPublicHoliday;
      }).length;

      // Col 6: Total Present Days (Inc. Sundays) = Col 3 + Col 5
      const totalPresentDaysIncSundays = daysPresent + holidayWorkingDays;

      const totalMinutes = empAttendances.reduce((acc, curr) => acc + (curr.totalMinutes || 0), 0);
      const hoursActive = Number((totalMinutes / 60).toFixed(1));

      const monthlySalary = emp.monthlySalary || 0;
      const dailySalary = emp.dailySalary || (monthlySalary ? Number((monthlySalary / 24).toFixed(2)) : 0);
      const hourlySalary = emp.hourlySalary || (dailySalary ? Number((dailySalary / 8).toFixed(2)) : (monthlySalary ? Number(((monthlySalary / 24) / 8).toFixed(2)) : 0));

      // Salary Acquired = (Monthly Salary * Total Present Days Inc. Sundays) / Total Days in Month
      // Formula: (Col 10 * Col 6) / Col 2
      const salaryAcquired = totalDaysToCount > 0
        ? Number(((monthlySalary * totalPresentDaysIncSundays) / totalDaysToCount).toFixed(2))
        : 0;

      // Calculate average login and logout times
      const clockIns = empAttendances.map(a => a.clockIn).filter(Boolean);
      const clockOuts = empAttendances.map(a => a.clockOut).filter(Boolean);

      let avgClockIn = '--';
      if (clockIns.length > 0) {
        const totalClockInMins = clockIns.reduce((sum, ci) => {
          const d = new Date(ci);
          return sum + (d.getHours() * 60 + d.getMinutes());
        }, 0);
        avgClockIn = formatAvgMinutes(totalClockInMins / clockIns.length);
      }

      let avgClockOut = '--';
      if (clockOuts.length > 0) {
        const totalClockOutMins = clockOuts.reduce((sum, co) => {
          const d = new Date(co);
          return sum + (d.getHours() * 60 + d.getMinutes());
        }, 0);
        avgClockOut = formatAvgMinutes(totalClockOutMins / clockOuts.length);
      }

      return {
        id: emp.id,
        name: emp.name,
        email: emp.email,
        totalDays: totalDaysToCount,
        daysPresent,
        daysAbsent,
        holidayWorkingDays,
        totalPresentDaysIncSundays,
        avgClockIn,
        avgClockOut,
        hoursActive,
        monthlySalary,
        salaryAcquired,
        reqNotMetDays,
        dailySalary,
        hourlySalary
      };
    });

    res.json(report);
  } catch (err) {
    console.error('Failed to fetch monthly salary report', err);
    res.status(500).json({ error: 'Failed to fetch monthly salary report' });
  }
});

// Delete leave
app.delete('/api/leaves/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.leaveRequest.delete({ where: { id: id } });
    io.emit('data-update');
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to delete leave' });
  }
});

// Get single employee
app.get('/api/employees/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const employee = await findEmployeeCaseInsensitive(id);
    if (!employee) return res.status(404).json({ error: 'Employee not found' });
    res.json({ name: employee.name, email: employee.email });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch employee' });
  }
});

// Update password (requires old password)
app.post('/api/employees/update-password', async (req, res) => {
  const { employeeId, oldPassword, newPassword } = req.body;
  if (typeof newPassword !== 'string' || newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const employee = await findEmployeeCaseInsensitive(employeeId);
    if (!employee) return res.status(404).json({ error: 'Employee not found' });

    if (employee.password !== oldPassword) {
      return res.status(401).json({ error: 'Incorrect old password' });
    }

    await prisma.employee.update({
      where: { id: employee.id },
      data: { password: newPassword }
    });

    res.json({ message: 'Password updated successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update password' });
  }
});

// Auto-Logout Cron Job (Runs every 5 minutes)
setInterval(async () => {
  try {
    const cutoff = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes ago
    const offlineEmployees = await prisma.liveTracking.findMany({
      where: {
        status: { in: ['ACTIVE', 'IDLE', 'LOCKED'] },
        lastSeen: { lt: cutoff }
      }
    });

    if (offlineEmployees.length > 0) {
      for (const emp of offlineEmployees) {
        // 1. Mark as OFFLINE
        await prisma.liveTracking.update({
          where: { employeeId: emp.employeeId },
          data: { status: 'OFFLINE' }
        });

        // 2. Backdate ClockOut
        const today = businessDate();
        const attendance = await prisma.attendance.findUnique({
          where: { employeeId_date: { employeeId: emp.employeeId, date: today } }
        });

        if (attendance && !attendance.clockOut) {
          await prisma.attendance.update({
            where: { id: attendance.id },
            data: { clockOut: emp.lastActiveTime || emp.lastSeen }
          });
        }
      }
      io.emit('live-update');
    }

    // Midnight Rollover Check (Check if it's 23:58 or 23:59 to close out the day)
    const now = new Date();
    const timeParts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: process.env.BUSINESS_TIMEZONE || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(part => [part.type, part.value]));
    if (Number(timeParts.hour) === 23 && Number(timeParts.minute) >= 55) {
      const today = businessDate(now);
      const openAttendances = await prisma.attendance.findMany({
        where: { date: today, clockOut: null }
      });
      for (const att of openAttendances) {
        const liveRecord = await prisma.liveTracking.findUnique({ where: { employeeId: att.employeeId } });
        await prisma.attendance.update({
          where: { id: att.id },
          data: { clockOut: liveRecord?.lastActiveTime || new Date() }
        });
      }
    }

  } catch (err) {
    console.error('Auto-Logout Cron Error:', err);
  }
}, 5 * 60 * 1000);

app.use((err, _req, res, _next) => {
  console.error('Request failed:', err.code || err.name);
  res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? 'Invalid request body' : 'Unable to complete request' });
});

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : 'Server failed to start.');
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

