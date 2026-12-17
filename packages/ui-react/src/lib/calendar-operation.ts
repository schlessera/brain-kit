export function calendarOperation(operation: string) {
  switch (operation) {
    case "calendar.event.create":
      return "Calendar event creation";
    case "calendar.event.update":
      return "Calendar event edit";
    case "calendar.event.delete":
      return "Calendar event deletion";
    case "calendar.event.respond":
      return "Calendar RSVP";
    default:
      return "Calendar change";
  }
}
