/* Best-effort egress guard for the opt-in WFC worker only.
 * A DS title needs IPv4 Internet traffic, not access to internal services.
 * This is not a complete security sandbox: access to WFC is also secret-gated.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdint.h>
#include <sys/socket.h>
#include <sys/types.h>

int ds_wfc_guard_active(void) { return 1; }

static int public_v4(uint32_t ip) {
    unsigned a=ip>>24, b=(ip>>16)&255, c=(ip>>8)&255;
    if(a==0 || a==10 || a==127 || a>=224) return 0;
    if(a==100 && b>=64 && b<=127) return 0;
    if(a==169 && b==254) return 0;
    if(a==172 && b>=16 && b<=31) return 0;
    if(a==192 && (b==168 || (b==0 && (c==0 || c==2)) || (b==88 && c==99))) return 0;
    if(a==198 && (b==18 || b==19 || (b==51 && c==100))) return 0;
    if(a==203 && b==0 && c==113) return 0;
    return 1;
}

static int permitted(const struct sockaddr *addr, socklen_t len) {
    if(!addr || !len) return 1; /* connected sockets */
    if(len < sizeof(sa_family_t)) return 0;
    if(addr->sa_family==AF_UNIX || addr->sa_family==AF_UNSPEC) return 1;
    if(addr->sa_family==AF_INET && len>=sizeof(struct sockaddr_in)) {
        return public_v4(ntohl(((const struct sockaddr_in*)addr)->sin_addr.s_addr));
    }
    if(addr->sa_family==AF_INET6 && len>=sizeof(struct sockaddr_in6)) {
        const struct in6_addr *ip=&((const struct sockaddr_in6*)addr)->sin6_addr;
        /* DS WFC is IPv4. Allow IPv4-mapped global addresses only. */
        if(IN6_IS_ADDR_V4MAPPED(ip)) {
            const unsigned char *p=ip->s6_addr+12;
            return public_v4(((uint32_t)p[0]<<24)|((uint32_t)p[1]<<16)|((uint32_t)p[2]<<8)|p[3]);
        }
    }
    return 0;
}

#define DENY_IF(cond) do { if(cond) { errno=EACCES; return -1; } } while(0)

int connect(int fd,const struct sockaddr *addr,socklen_t len) {
    DENY_IF(!permitted(addr,len));
    int (*real)(int,const struct sockaddr*,socklen_t)=dlsym(RTLD_NEXT,"connect");
    if(!real){errno=ENOSYS;return -1;}
    return real(fd,addr,len);
}
ssize_t sendto(int fd,const void *buf,size_t n,int flags,const struct sockaddr *addr,socklen_t len) {
    DENY_IF(!permitted(addr,len));
    ssize_t (*real)(int,const void*,size_t,int,const struct sockaddr*,socklen_t)=dlsym(RTLD_NEXT,"sendto");
    if(!real){errno=ENOSYS;return -1;}
    return real(fd,buf,n,flags,addr,len);
}
ssize_t sendmsg(int fd,const struct msghdr *msg,int flags) {
    DENY_IF(msg && !permitted(msg->msg_name,msg->msg_namelen));
    ssize_t (*real)(int,const struct msghdr*,int)=dlsym(RTLD_NEXT,"sendmsg");
    if(!real){errno=ENOSYS;return -1;}
    return real(fd,msg,flags);
}
int sendmmsg(int fd,struct mmsghdr *msgs,unsigned int n,int flags) {
    for(unsigned int i=0;i<n;i++) DENY_IF(!permitted(msgs[i].msg_hdr.msg_name,msgs[i].msg_hdr.msg_namelen));
    int (*real)(int,struct mmsghdr*,unsigned int,int)=dlsym(RTLD_NEXT,"sendmmsg");
    if(!real){errno=ENOSYS;return -1;}
    return real(fd,msgs,n,flags);
}
