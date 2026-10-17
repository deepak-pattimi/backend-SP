function monthlyReport(employees, attendances, appActivities) {
  const employeeById = new Map(employees.map(employee => [employee.id, employee]));
  const appsByDay = new Map();
  const formatDuration = seconds => {
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  };
  for (const app of appActivities) {
    const key = JSON.stringify([app.employeeId, app.date]);
    if (!appsByDay.has(key)) appsByDay.set(key, new Map());
    const apps = appsByDay.get(key);
    apps.set(app.appName, (apps.get(app.appName) || 0) + (app._sum.durationSec || 0));
  }
  return attendances.flatMap(att => {
    const employee = employeeById.get(att.employeeId);
    if (!employee) return [];
    const apps = appsByDay.get(JSON.stringify([att.employeeId, att.date])) || new Map();
    return [{
      id: employee.id, employeeId: employee.id, name: employee.name,
      date: att.date, clockIn: att.clockIn, clockOut: att.clockOut,
      systemBootTime: att.systemBootTime, totalMinutes: att.totalMinutes,
      appUsageStr: [...apps].sort((a, b) => b[1] - a[1])
        .map(([name, duration]) => `${name} (${formatDuration(duration)})`).join(', ') || 'No app usage recorded'
    }];
  });
}
module.exports = { monthlyReport };
